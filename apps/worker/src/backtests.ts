import {
  ENGINE_FAILURE_TEXT,
  BarLoadError,
  runWorkPackage,
  type MembershipCoverage,
} from '@tm/backtest';
import {
  claimBacktestRun,
  recordRunner,
  type BacktestRunner,
  completeRun,
  failRun,
  finishCanceled,
  loadRunWork,
  renewLease,
  withTenant,
  researchTx,
  type ResearchStore,
  type BacktestRunStatus,
  type Database,
} from '@tm/db';
import {
  UnsupportedBarRequestError,
  type BuiltinUniverse,
  type HistoricalDataProvider,
  type MembershipSpan,
} from '@tm/domain';
import type { Logger } from 'pino';
import { BACKTEST_HEARTBEAT, startHeartbeat } from './backtest-heartbeat';
import { buildWorkPackage, pickMembers } from './backtest-package';
import { BacktestTrace } from './backtest-trace';
import type { FundamentalsLoader } from './fundamentals';
import type { OptionsHistory } from './options-trading/backtest-data';
import { setupRuns } from './setup-runs';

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
    range?: { from: string; to: string; historicalOnly?: boolean },
  ) => Promise<{
    ids: string[];
    warnings: string[];
    spans?: Map<string, MembershipSpan[]>;
    /** The group's member count and data date, for the result's face (O208). */
    coverage?: Omit<MembershipCoverage, 'priceable'>;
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

export { pickMembers };

/** How often a simulation that awaits renews its lease (ADR 0132). */
const KEEP_LEASE_EVERY_MS = 60_000;

/** The run's lease is gone, or a cancel was asked, while the simulation ran. */
class LeaseEnded extends Error {
  constructor(readonly reason: 'lost' | 'canceled') {
    super(`The back test's lease ended (${reason})`);
  }
}

/**
 * One back-test code path (N814, ADR 0223 B): claim, build the run's work
 * package from Core (`buildWorkPackage`), run it with this worker's provider
 * as its bars (`runWorkPackage`), store. The Studio runs the same package
 * through the same `runWorkPackage` with bars from its local store.
 */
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

  async function attempt(): Promise<ProcessOutcome> {
    try {
      const done = trace.stage('load_run');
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

      // Hundreds of members (and their filings) take a while to load; keep the lease while they do.
      let lastRenew = Date.now();
      const keepWhileLoading = async () => {
        if (Date.now() - lastRenew < (leaseSeconds * 1000) / 3) return;
        lastRenew = Date.now();
        await renew();
      };
      const pkg = await buildWorkPackage(
        {
          db,
          userId,
          inTenant,
          ...(options.resolveUniverse ? { resolveUniverse: options.resolveUniverse } : {}),
          ...(options.fundamentals ? { fundamentals: options.fundamentals } : {}),
          ...(options.maxBars !== undefined ? { maxBars: options.maxBars } : {}),
          stage: (name) => trace.stage(name),
          onProgress: keepWhileLoading,
        },
        runId,
        work,
      );
      const machine = pkg.machine !== undefined || pkg.volTarget !== undefined;
      /** The lease the simulation starts on (ADR 0081; N774: the heartbeat keeps it). */
      let simulateLease = leaseSeconds;
      const ran = await runWorkPackage(
        pkg,
        {
          bars: provider,
          ...(options.optionsHistory ? { optionsHistory: options.optionsHistory } : {}),
        },
        {
          stage: (name) => {
            const end = trace.stage(name);
            return name === 'load_bars'
              ? (counts) => end({ ...counts, loads: trace.loadsByInterval() })
              : end;
          },
          onBarsProgress: keepWhileLoading,
          beforeSimulate: async (kind) => {
            // The simulation can't renew while it runs, so it starts on a longer lease
            // and no other worker can claim the run under it (ADR 0081).
            const end = trace.stage('renew_before_simulate');
            simulateLease =
              kind === 'strategy' && heartbeat.active
                ? leaseSeconds
                : Math.max(leaseSeconds, options.simulateLeaseSeconds ?? 600);
            const lease = await renew(simulateLease);
            end(kind === 'strategy' ? { leaseSeconds: simulateLease } : {});
            if (!lease) return 'lost';
            return lease.cancelRequested ? 'canceled' : 'go';
          },
          onSimulating: () => heartbeat.stage('simulating'),
          onProgress: heartbeat.progress,
          beforeOptionsLoad: () => keepLease(simulateLease),
        },
      );
      if (ran.status === 'canceled')
        return (await inTenant((tx) => finishCanceled(tx, runId, workerId))) ?? 'lost';
      if (ran.status !== 'done') return 'lost';
      const { result } = ran;

      const saved = trace.stage('save_result');
      if (!machine) heartbeat.stage('saving');
      const toResearch = options.research?.separate
        ? researchTx(options.research, { userId })
        : undefined;
      const status = await inTenant((tx) =>
        completeRun(tx, userId, runId, workerId, result, toResearch),
      );
      saved(
        machine
          ? { status, resultBytes: jsonBytes(result) }
          : { status, trades: result.trades.length, resultBytes: jsonBytes(result) },
      );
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

/** Size of a result as stored, or -1 when it can't be measured. */
function jsonBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return -1;
  }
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
        outcome = await setupRuns.time('railway.backtests', () => processNextRun(options));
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
