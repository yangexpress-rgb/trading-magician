import {
  BarLoadError,
  estimateWorkload,
  workloadProblem,
  dataCoverage,
  dataQuality,
  loadData,
  dealsBeforeFirstDate,
  earningsBeforeFirstDate,
  optionsBeforeFirstDate,
  ratesBeforeFirstDate,
  shortBeforeFirstDate,
  planMachineSeries,
  planProcessSeries,
  planSeries,
  simulate,
  simulateMachine,
  watchOnlyInstruments,
  type InstrumentRef,
  type LoadedData,
  type MembershipCoverage,
  ENGINE_FAILURE_TEXT,
} from '@tm/backtest';
import {
  claimBacktestRun,
  instrumentRefs,
  recordRunner,
  type BacktestRunner,
  completeRun,
  failRun,
  finishCanceled,
  loadOptionSignals,
  loadMlPredictions,
  loadRunWork,
  renewLease,
  withTenant,
  researchTx,
  type ResearchStore,
  type BacktestRunStatus,
  type Database,
  loadEventData,
} from '@tm/db';
import {
  fundamentalInstruments,
  listMembers,
  eventInstruments,
  mlReads,
  optionInstruments,
  UnsupportedBarRequestError,
  type BuiltinUniverse,
  type HistoricalDataProvider,
  type MembershipSpan,
} from '@tm/domain';
import type { Logger } from 'pino';
import { BACKTEST_HEARTBEAT, startHeartbeat } from './backtest-heartbeat';
import { BacktestTrace } from './backtest-trace';
import { NO_COMPANY_FEED, type FundamentalsLoader } from './fundamentals';
import {
  hasOptionLegs,
  loadContractLists,
  optionsBacktestProblem,
  simulateProcessWithOptions,
  simulateWithOptions,
  type OptionsHistory,
} from './options-trading/backtest-data';

/**
 * Runs queued back tests (Design v1.0 §7.2, ADR 0009). One run at a time per
 * loop: claim, load the pinned rules and the bars, simulate, store. The lease
 * is renewed between steps, and a cancel request is honoured at each one. A
 * worker that dies leaves its lease to lapse; the queue then hands the run to
 * another worker, up to `maxAttempts`.
 */

export interface BacktestWorkerOptions {
  db: Database;
  /** Where a run's trades are stored (ADR 0115: the Research Store); defaults to `db`. */
  research?: ResearchStore;
  /**
   * Bars for a run: one provider, or one per tenant that resolves its routes
   * (ADR 0017). A 5-minute run asks for its bars as background work, paced
   * within each Alpaca key's request budget (ADR 0063).
   */
  provider:
    | HistoricalDataProvider
    | ((userId: string, run: { background: boolean }) => HistoricalDataProvider);
  workerId: string;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  leaseSeconds?: number;
  maxAttempts?: number;
  /** Resolves a built-in stock group for a tenant (Design v1.2 item 1, ADR 0080). */
  resolveUniverse?: (
    userId: string,
    group: BuiltinUniverse,
    /** The run's days: groups with a history resolve to their members over them (N324). */
    range?: { from: string; to: string },
  ) => Promise<{
    ids: string[];
    warnings: string[];
    spans?: Map<string, MembershipSpan[]>;
    /** The group's member count and data date, for the result's face (O208). */
    coverage?: { label: string; asOf: string; pointInTime: boolean; members: number };
  }>;
  /** Point-in-time company filings, for strategies with fundamental metrics (v1.2 item 6). */
  fundamentals?: FundamentalsLoader;
  /**
   * Lease taken just before the simulation, which runs without yielding and so
   * can't renew (ADR 0081). Defaults to 10 minutes; the workload limit keeps
   * simulations far shorter.
   */
  simulateLeaseSeconds?: number;
  /**
   * Alpaca's option contracts and contract bars, for strategies whose legs
   * trade options (options brief §11, ADR 0123); read when a run needs them.
   */
  optionsHistory?: () => OptionsHistory | undefined;
  /** Most estimated bars a run may hold (tests lower it; ADR 0081). */
  maxBars?: number;
  /** How often a running attempt logs its stage and memory (0 turns it off). */
  heartbeatMs?: number;
  /**
   * N774 (spec Dec 18 Q4): the worker's database address, for the run's heartbeat
   * thread. Without it the run keeps the older renewals and the long simulate lease.
   */
  databaseUrl?: string;
  /** N774: the heartbeat's timings (tests shorten them). */
  heartbeat?: Partial<{ everyMs: number; leaseSeconds: number; stallMs: number }>;
  /**
   * N812: this runner's name and code commit, recorded on each run it claims and kept after
   * the run finishes. Without it the run's "ran on" stays empty.
   */
  runner?: BacktestRunner;
}

export type ProcessOutcome = 'idle' | 'lost' | BacktestRunStatus;

// N785: the run page reads an engine failure by this start (ENGINE_FAILURE_TEXT).
const GENERIC_FAILURE = `${ENGINE_FAILURE_TEXT} Try again, or change the dates.`;

/**
 * What to tell the person (v1.2 review: "surface the real error"). Data
 * problems explain themselves and name the symbol; anything else gives the
 * error's kind and text with addresses and anything key-like removed.
 */
export function userMessage(error: unknown): string {
  if (error instanceof UnsupportedBarRequestError || error instanceof BarLoadError)
    return error.message.slice(0, 500);
  if (error instanceof Error && error.message.startsWith('The strategy uses')) return error.message;
  if (error instanceof Error && error.message) {
    const text = scrub(error.message).slice(0, 300);
    return `${GENERIC_FAILURE} Reason: ${error.name && error.name !== 'Error' ? `${error.name}: ` : ''}${text}`;
  }
  return GENERIC_FAILURE;
}

/** Drops URLs, connection strings and long token-like runs from an error's text. */
export function scrub(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[address]')
    .replace(/\b[A-Za-z0-9_\-+/=]{24,}\b/g, '[hidden]')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The group members a run tests when only some were picked (N235), in the
 * group's order, and a warning naming picks that left the group since.
 */
export function pickMembers(
  members: readonly string[],
  symbols: readonly string[],
  symbolOf: (id: string) => string | undefined,
): { members: string[]; warning?: string } {
  const picked = new Set(symbols.map((s) => s.toUpperCase()));
  const kept = members.filter((id) => picked.has(symbolOf(id)?.toUpperCase() ?? ''));
  const found = new Set(kept.map((id) => symbolOf(id)?.toUpperCase()));
  const absent = [...picked].filter((s) => !found.has(s));
  const names = (list: string[]) => `${list.slice(0, 10).join(', ')}${list.length > 10 ? '…' : ''}`;
  if (kept.length === 0) {
    return {
      members: [],
      warning: `None of the instruments picked for this back test are in the group now: ${names([...picked])}`,
    };
  }
  if (absent.length === 0) return { members: kept };
  return {
    members: kept,
    warning: `${absent.length === 1 ? 'This pick is' : 'These picks are'} no longer in the group and ${absent.length === 1 ? 'was' : 'were'} left out: ${names(absent)}`,
  };
}

/** How often a simulation that awaits renews its lease (ADR 0132). */
const KEEP_LEASE_EVERY_MS = 60_000;

/** The run's lease is gone, or a cancel was asked, while the simulation ran. */
class LeaseEnded extends Error {
  constructor(readonly reason: 'lost' | 'canceled') {
    super(`The back test's lease ended (${reason})`);
  }
}

export async function processNextRun(options: BacktestWorkerOptions): Promise<ProcessOutcome> {
  const { db, workerId, logger } = options;
  // N774: with a heartbeat thread the lease is 3 minutes; a run is tried twice.
  const leaseSeconds =
    options.leaseSeconds ??
    (options.databaseUrl
      ? (options.heartbeat?.leaseSeconds ?? BACKTEST_HEARTBEAT.leaseSeconds)
      : 120);
  const maxAttempts = options.maxAttempts ?? BACKTEST_HEARTBEAT.maxAttempts;
  const claim = await claimBacktestRun(db, workerId, { leaseSeconds, maxAttempts });
  if (!claim) return 'idle';
  const { runId, userId } = claim;
  const inTenant = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, { userId }, fn);
  const started = Date.now();
  logger.info({ runId, ranOn: options.runner?.name }, 'back test claimed');
  // N812: name the runner and its commit on the run at each claim; a retry elsewhere overwrites.
  if (options.runner) {
    const runner = options.runner;
    await inTenant((tx) => recordRunner(tx, runId, workerId, runner)).catch((error: unknown) =>
      logger.warn({ runId, err: error }, 'back test runner not recorded'),
    );
  }
  const heartbeat = startHeartbeat({
    databaseUrl: options.databaseUrl ?? '',
    runId,
    userId,
    workerId,
    leaseSeconds,
    ...(options.heartbeat?.everyMs ? { everyMs: options.heartbeat.everyMs } : {}),
    ...(options.heartbeat?.stallMs ? { stallMs: options.heartbeat.stallMs } : {}),
    onEvent: (e) => {
      if (e.type === 'stalled' || e.type === 'lost' || e.type === 'error')
        logger.warn({ runId, heartbeat: e.type, message: e.message }, 'back test heartbeat');
    },
  });
  heartbeat.stage('loading');
  const trace = new BacktestTrace(
    logger,
    { runId, workerId, leaseSeconds, maxAttempts },
    options.heartbeatMs,
  );
  const renew = async (seconds = leaseSeconds) => {
    const lease = await inTenant((tx) => renewLease(tx, runId, workerId, seconds));
    trace.renewed(lease !== null);
    return lease;
  };
  /**
   * For a simulation that awaits as it goes (an options process fetches each
   * pick's bars, ADR 0132): renews the lease once a minute so a long run
   * keeps it, and stops the run if the lease is gone or a cancel was asked.
   */
  const keepLease = (seconds: number) => {
    let last = Date.now();
    return async () => {
      if (Date.now() - last < KEEP_LEASE_EVERY_MS) return;
      last = Date.now();
      const lease = await renew(seconds);
      if (!lease) throw new LeaseEnded('lost');
      if (lease.cancelRequested) throw new LeaseEnded('canceled');
    };
  };
  let outcome: ProcessOutcome = 'lost';
  try {
    outcome = await attempt();
    return outcome;
  } finally {
    await heartbeat.stop();
    trace.finish(outcome);
  }

  function machineAttempt(
    machine: Parameters<typeof runMachine>[1],
    work: Parameters<typeof runMachine>[2],
    provider: Parameters<typeof runMachine>[3],
  ): Promise<ProcessOutcome> {
    return runMachine(
      { trace, renew, inTenant, options, runId, userId, workerId, leaseSeconds, started },
      machine,
      work,
      provider,
    );
  }

  async function attempt(): Promise<ProcessOutcome> {
    try {
      let done = trace.stage('load_run');
      const work = await inTenant((tx) => loadRunWork(tx, runId, workerId));
      if (!work) return 'lost';
      trace.attempt = work.attempts;
      done({ interval: work.inputs.interval, from: work.inputs.from, to: work.inputs.to });
      const inner =
        typeof options.provider === 'function'
          ? options.provider(userId, { background: work.inputs.interval === '5m' })
          : options.provider;
      const provider = trace.provider(inner);
      if (work.cancelRequested)
        return (await inTenant((tx) => finishCanceled(tx, runId, workerId))) ?? 'lost';
      if (work.machine) return await machineAttempt(work.machine, work, provider);

      // A Selection group's universe: a list as stored, or a built-in stock group resolved now.
      const trade = work.definition.trade;
      let members = listMembers(work.definition);
      /** Point-in-time members (N324): each one's spans in the group; absent for today's list. */
      let memberSpans: Map<string, MembershipSpan[]> | undefined;
      /** Whose members a group run tests, before pricing (O208). */
      let membership: Omit<MembershipCoverage, 'priceable'> | undefined =
        trade.kind === 'group' && trade.universe.type === 'list'
          ? { label: 'the list', asOf: null, pointInTime: false, members: members.length }
          : undefined;
      const universeWarnings: string[] = [];
      const instruments = new Map<string, InstrumentRef>(work.instruments);
      done = trace.stage('resolve_universe');
      if (trade.kind === 'group' && trade.universe.type === 'builtin') {
        if (!options.resolveUniverse)
          throw new UnsupportedBarRequestError('This worker cannot resolve built-in stock groups');
        const resolved = await options.resolveUniverse(userId, trade.universe.id, {
          from: work.inputs.from,
          to: work.inputs.to,
        });
        members = resolved.ids;
        memberSpans = resolved.spans;
        if (resolved.coverage) membership = resolved.coverage;
        universeWarnings.push(...resolved.warnings);
        const refs = await inTenant((tx) => instrumentRefs(tx, members));
        for (const [id, ref] of refs) instruments.set(id, ref);
      }
      // Only the members picked for this run (N235); the rest of the group is left out.
      if (work.inputs.symbols && trade.kind === 'group') {
        const missing = members.filter((id) => !instruments.has(id));
        if (missing.length > 0) {
          const refs = await inTenant((tx) => instrumentRefs(tx, missing));
          for (const [id, ref] of refs) instruments.set(id, ref);
        }
        const narrowed = pickMembers(
          members,
          work.inputs.symbols,
          (id) => instruments.get(id)?.symbol,
        );
        if (narrowed.members.length === 0)
          throw new UnsupportedBarRequestError(
            narrowed.warning ?? 'No picked instruments are in the group',
          );
        members = narrowed.members;
        if (membership) membership = { ...membership, members: members.length };
        if (narrowed.warning) universeWarnings.push(narrowed.warning);
      }
      done({ members: members.length, warnings: universeWarnings.length });
      done = trace.stage('plan_series');
      // An options process reads its underlying's daily bars, split-adjusted only (ADR 0132).
      const plans = work.definition.process
        ? planProcessSeries(work.definition, work.inputs)
        : planSeries(work.definition, work.inputs, members, watchOnlyInstruments(instruments));
      const workload = estimateWorkload(plans);
      done({ ...workload });
      // Too much price data crashes the worker part way through loading (ADR 0081).
      const tooBig = workloadProblem(plans, options.maxBars);
      if (tooBig) throw new UnsupportedBarRequestError(tooBig);
      // Hundreds of members take a while to load; keep the lease while they do.
      let lastRenew = Date.now();
      done = trace.stage('load_bars');
      const data = await loadData(
        provider,
        plans,
        instruments,
        async () => {
          if (Date.now() - lastRenew < (leaseSeconds * 1000) / 3) return;
          lastRenew = Date.now();
          await renew();
        },
        // A member whose bars fail is left out with a warning, not the whole run.
        new Set(members),
      );
      done({
        seriesLoaded: data.series.size,
        barsLoaded: [...data.series.values()].reduce((n, b) => n + b.length, 0),
        loads: trace.loadsByInterval(),
      });
      data.warnings.push(...universeWarnings);
      // No bars in the run's dates means nothing to trade on: say so, not "0%" (N456).
      const coverage = dataCoverage(data, plans, instruments, work.inputs.from, work.inputs.to);
      if (coverage.problem) throw new UnsupportedBarRequestError(coverage.problem);
      data.warnings.push(...coverage.warnings);
      done = trace.stage('load_fundamentals');
      const companies = fundamentalInstruments(work.definition, members);
      if (companies.length > 0) {
        if (!options.fundamentals) throw new UnsupportedBarRequestError(NO_COMPANY_FEED);
        const loaded = await options.fundamentals(
          userId,
          companies.flatMap((id) => {
            const ref = instruments.get(id);
            return ref ? [{ id, symbol: ref.symbol }] : [];
          }),
          {
            onProgress: async () => {
              if (Date.now() - lastRenew < (leaseSeconds * 1000) / 3) return;
              lastRenew = Date.now();
              await renew();
            },
          },
        );
        data.fundamentals = loaded.byId;
        data.warnings.push(...loaded.warnings);
      }
      done({ companies: companies.length });
      // End-of-day options signals (options data brief v2 §5.3), read point in time by the engine.
      done = trace.stage('load_options');
      const underlyings = optionInstruments(work.definition, members);
      if (underlyings.length > 0) {
        data.options = await loadOptionSignals(db, underlyings);
        for (const id of underlyings) {
          // A Selection member without options data just reads unknown; a named underlying fails.
          if (members.includes(id)) continue;
          const problem = optionsBeforeFirstDate(
            instruments.get(id)?.symbol ?? 'this instrument',
            data.options.get(id),
            work.inputs.to,
          );
          if (problem) throw new UnsupportedBarRequestError(problem);
        }
      }
      done({ underlyings: underlyings.length });
      // Earnings, deals and rates (free data feeds brief v1 §6), read point in time by the engine.
      done = trace.stage('load_events');
      const eventReads = eventInstruments(work.definition, members);
      if (eventReads.size > 0) {
        const events = await loadEventData(db, eventReads);
        data.events = events;
        for (const [id, metrics] of eventReads) {
          // A Selection member without event data just reads unknown; a named stock fails.
          if (members.includes(id)) continue;
          const symbol = instruments.get(id)?.symbol ?? 'this instrument';
          const reads = [...metrics];
          const problem =
            (reads.some((m) => m.startsWith('earnings.') && m !== 'earnings.next_earnings_days')
              ? earningsBeforeFirstDate(symbol, data.events, id, work.inputs.to)
              : undefined) ??
            (reads.some((m) => m.startsWith('deals.'))
              ? dealsBeforeFirstDate(data.events, work.inputs.to)
              : undefined) ??
            reads
              .filter((m) => m.startsWith('rates.'))
              .map((m) => ratesBeforeFirstDate(events, work.inputs.to, m))
              .find((p) => p !== undefined) ??
            (reads.some((m) => m.startsWith('short.'))
              ? shortBeforeFirstDate(symbol, events, id, work.inputs.to)
              : undefined);
          if (problem) throw new UnsupportedBarRequestError(problem);
        }
      }
      done({
        instruments: eventReads.size,
        metrics: [...new Set([...eventReads.values()].flatMap((m) => [...m]))],
        earningsReleases: data.events ? count(data.events.earnings) : 0,
        calendarRows: data.events ? count(data.events.calendar) : 0,
      });
      // Stored model scores (ML brief v1 §8): signal reads, outside the bar plan and its cap.
      done = trace.stage('load_ml');
      const mlWanted = mlReads(work.definition, members);
      if (mlWanted.size > 0) {
        data.ml = await loadMlPredictions(db, mlWanted);
        for (const [key, ids] of mlWanted) {
          const byId = data.ml.get(key);
          const dates = [...(byId?.values() ?? [])].flatMap((l) => l.map((p) => p.asOf)).sort();
          const first = dates[0];
          if (!first || first > work.inputs.to)
            throw new UnsupportedBarRequestError(
              first
                ? `Model ${key} has no scores before ${first}`
                : `Model ${key} has no stored scores yet`,
            );
          if (first > work.inputs.from)
            data.warnings.push(
              `Model ${key} scores start ${first}: before then ml.score is unknown and nothing ranks by it`,
            );
          // A named stock without any score fails; a Selection member just reads unknown.
          for (const id of ids) {
            if (members.includes(id) || byId?.get(id)?.length) continue;
            const symbol = instruments.get(id)?.symbol ?? 'this instrument';
            throw new UnsupportedBarRequestError(`Model ${key} has no scores for ${symbol}`);
          }
        }
      }
      done({ models: mlWanted.size });
      // The simulation can't renew while it runs, so it starts on a longer lease
      // and no other worker can claim the run under it (ADR 0081).
      done = trace.stage('renew_before_simulate');
      // N774: a heartbeat thread keeps the lease while the simulation runs.
      const simulateLease = heartbeat.active
        ? leaseSeconds
        : Math.max(leaseSeconds, options.simulateLeaseSeconds ?? 600);
      const lease = await renew(simulateLease);
      done({ leaseSeconds: simulateLease });
      if (!lease) return 'lost';
      if (lease.cancelRequested) {
        return (await inTenant((tx) => finishCanceled(tx, runId, workerId))) ?? 'lost';
      }

      // Options legs (ADR 0123): contracts point in time, read before the simulation.
      const optionsHistory = hasOptionLegs(work.definition)
        ? options.optionsHistory?.()
        : undefined;
      let contracts: Awaited<ReturnType<typeof loadContractLists>> | undefined;
      if (hasOptionLegs(work.definition)) {
        const problem = optionsBacktestProblem(work.definition, work.inputs, optionsHistory);
        if (problem || !optionsHistory) throw new UnsupportedBarRequestError(problem ?? '');
        done = trace.stage('load_option_contracts');
        contracts = await loadContractLists(
          work.definition,
          instruments,
          data,
          work.inputs,
          optionsHistory,
        );
        done({ underlyings: contracts.size });
      }

      done = trace.stage('simulate');
      heartbeat.stage('simulating');
      const simulation = {
        definition: work.definition,
        instruments,
        inputs: work.inputs,
        data,
        members,
        ...(memberSpans ? { memberSpans } : {}),
        onProgress: heartbeat.progress,
      };
      const result =
        contracts && optionsHistory
          ? work.definition.process
            ? await simulateProcessWithOptions(
                simulation,
                contracts,
                optionsHistory,
                keepLease(simulateLease),
              )
            : await simulateWithOptions(simulation, contracts, optionsHistory)
          : simulate(simulation);
      if (membership) result.membership = { ...membership, priceable: priced(members, data) };
      // N788 (spec Dec 18 P2-9): what the data was missing, for the Data quality section.
      result.dataQuality = dataQuality(
        data,
        plans,
        (id) => instruments.get(id)?.symbol,
        work.inputs.to,
      );
      done({
        steps: result.equity.length,
        instruments: members.length || instruments.size,
        cycles: result.metrics.cycles,
        trades: result.trades.length,
      });
      done = trace.stage('save_result');
      heartbeat.stage('saving');
      const toResearch = options.research?.separate
        ? researchTx(options.research, { userId })
        : undefined;
      const status = await inTenant((tx) =>
        completeRun(tx, userId, runId, workerId, result, toResearch),
      );
      done({ status, trades: result.trades.length, resultBytes: jsonBytes(result) });
      logger.info({ runId, status, ms: Date.now() - started }, 'back test finished');
      return status ?? 'lost';
    } catch (error) {
      if (error instanceof LeaseEnded) {
        if (error.reason === 'canceled')
          return (await inTenant((tx) => finishCanceled(tx, runId, workerId))) ?? 'lost';
        return 'lost';
      }
      const e = error as { name?: string; message?: string };
      logger.error({ runId, err: { name: e.name, message: e.message } }, 'back test failed');
      const failed = await inTenant((tx) => failRun(tx, runId, workerId, userMessage(error)));
      return failed ? 'failed' : 'lost';
    }
  }
}

/**
 * A state machine's run (ADR 0124 P3b): daily bars for the rows and targets,
 * from the start of the data when a row reads all history (§3), then
 * `simulateMachine`, stored like any other result.
 */
async function runMachine(
  ctx: {
    trace: BacktestTrace;
    renew: (seconds?: number) => Promise<{ cancelRequested: boolean } | null>;
    inTenant: <T>(fn: Parameters<typeof withTenant<T>>[2]) => Promise<T>;
    options: BacktestWorkerOptions;
    runId: string;
    userId: string;
    workerId: string;
    leaseSeconds: number;
    started: number;
  },
  machine: NonNullable<Awaited<ReturnType<typeof loadRunWork>>>['machine'] & object,
  work: NonNullable<Awaited<ReturnType<typeof loadRunWork>>>,
  provider: Parameters<typeof loadData>[0],
): Promise<ProcessOutcome> {
  const { trace, renew, inTenant, options, runId, userId, workerId, leaseSeconds } = ctx;
  let done = trace.stage('plan_series');
  const plans = planMachineSeries(machine, work.inputs);
  done({ ...estimateWorkload(plans) });
  const tooBig = workloadProblem(plans, options.maxBars);
  if (tooBig) throw new UnsupportedBarRequestError(tooBig);
  let lastRenew = Date.now();
  done = trace.stage('load_bars');
  const data = await loadData(provider, plans, work.instruments, async () => {
    if (Date.now() - lastRenew < (leaseSeconds * 1000) / 3) return;
    lastRenew = Date.now();
    await renew();
  });
  done({ seriesLoaded: data.series.size, loads: trace.loadsByInterval() });
  const coverage = dataCoverage(data, plans, work.instruments, work.inputs.from, work.inputs.to);
  if (coverage.problem) throw new UnsupportedBarRequestError(coverage.problem);
  data.warnings.push(...coverage.warnings);
  done = trace.stage('renew_before_simulate');
  const lease = await renew(Math.max(leaseSeconds, options.simulateLeaseSeconds ?? 600));
  done({});
  if (!lease) return 'lost';
  if (lease.cancelRequested)
    return (await inTenant((tx) => finishCanceled(tx, runId, workerId))) ?? 'lost';
  done = trace.stage('simulate');
  const result = simulateMachine({
    definition: machine,
    instruments: work.instruments,
    inputs: work.inputs,
    data,
  });
  result.dataQuality = dataQuality(
    data,
    plans,
    (id) => work.instruments.get(id)?.symbol,
    work.inputs.to,
  );
  done({ steps: result.equity.length, transitions: result.machine?.transitions.length ?? 0 });
  done = trace.stage('save_result');
  const toResearch = options.research?.separate
    ? researchTx(options.research, { userId })
    : undefined;
  const status = await inTenant((tx) =>
    completeRun(tx, userId, runId, workerId, result, toResearch),
  );
  done({ status, resultBytes: jsonBytes(result) });
  options.logger.info({ runId, status, ms: Date.now() - ctx.started }, 'back test finished');
  return status ?? 'lost';
}

/** How many of the members the run loaded any price bars for (O208). */
function priced(members: readonly string[], data: LoadedData): number {
  const withBars = new Set<string>();
  for (const [key, bars] of data.series)
    if (bars.length > 0) withBars.add(key.slice(0, key.indexOf('|')));
  return members.filter((id) => withBars.has(id)).length;
}

/** Size of a result as stored, or -1 when it can't be measured. */
function jsonBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return -1;
  }
}

/** Rows held across a map of lists (a count for the stage log). */
function count(map: ReadonlyMap<string, readonly unknown[]>): number {
  let n = 0;
  for (const list of map.values()) n += list.length;
  return n;
}

export interface BacktestLoop {
  stop: () => Promise<void>;
}

/**
 * Heap one back-test slot plans for (N711): the largest run the bar cap lets in
 * (`MAX_BACKTEST_BARS`, about 1.2 million bars) peaked near 1.4 GB in the
 * Nov 11 diagnosis, so each slot keeps 1.6 GB.
 */
export const BACKTEST_SLOT_BYTES = 1.6 * 1024 ** 3;

/**
 * How many back tests this worker runs side by side (N711, ADR 0197): what
 * `BACKTEST_CONCURRENCY` asks for, never more than the heap holds at
 * `BACKTEST_SLOT_BYTES` a slot, and always 1 under the production profile,
 * whose worker the live fleet shares. Each run keeps its own bar cap.
 */
export function backtestSlots(input: {
  requested: number;
  heapLimitBytes: number;
  profile?: string | undefined;
}): { slots: number; reason?: 'production' | 'heap' } {
  const requested = Math.max(1, Math.floor(input.requested));
  if (requested === 1) return { slots: 1 };
  if (input.profile === 'production') return { slots: 1, reason: 'production' };
  const fits = Math.max(1, Math.floor(input.heapLimitBytes / BACKTEST_SLOT_BYTES));
  return fits < requested ? { slots: fits, reason: 'heap' } : { slots: requested };
}

/**
 * Starts `slots` queue loops in this process (N711). Each claims under its own
 * worker id (`worker#2`, …), so leases and renewals stay per run. A
 * simulation runs without yielding (ADR 0081), and while one does, the other
 * loops can't renew their leases; with more than one slot every run is
 * therefore claimed with the simulation's lease (10 minutes), so a run that
 * waits behind another's simulation is never taken for abandoned. Loading
 * bars, reading filings and storing results overlap; simulations take turns
 * on the one JavaScript thread.
 */
export function startBacktestLoops(
  options: BacktestWorkerOptions & { pollMs?: number; slots: number },
): BacktestLoop {
  const { slots, ...rest } = options;
  if (slots <= 1) return startBacktestLoop(rest);
  // One slot's simulation holds the thread every slot shares, so without heartbeat threads
  // each slot's lease must outlast it (N774: with them, each run keeps its own lease).
  const leaseSeconds = rest.databaseUrl
    ? rest.leaseSeconds
    : Math.max(rest.leaseSeconds ?? 120, rest.simulateLeaseSeconds ?? 600);
  const loops = Array.from({ length: slots }, (_, i) =>
    startBacktestLoop({
      ...rest,
      workerId: i === 0 ? rest.workerId : `${rest.workerId}#${i + 1}`,
      ...(leaseSeconds !== undefined ? { leaseSeconds } : {}),
    }),
  );
  return {
    stop: async () => {
      await Promise.all(loops.map((l) => l.stop()));
    },
  };
}

/** Polls the queue until stopped, sleeping `pollMs` whenever it is empty. */
export function startBacktestLoop(
  options: BacktestWorkerOptions & { pollMs?: number },
): BacktestLoop {
  const pollMs = options.pollMs ?? 1000;
  let running = true;
  let wake: (() => void) | undefined;
  const sleep = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, pollMs);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const done = (async () => {
    while (running) {
      let outcome: ProcessOutcome = 'idle';
      try {
        outcome = await processNextRun(options);
      } catch (error) {
        // The queue itself is unreachable (database down): back off and retry.
        const e = error as { name?: string; message?: string };
        options.logger.warn(
          { err: { name: e.name, message: e.message } },
          'back-test queue unavailable',
        );
      }
      if (outcome === 'idle' && running) await sleep();
    }
  })();

  return {
    stop: async () => {
      running = false;
      wake?.();
      await done;
    },
  };
}
