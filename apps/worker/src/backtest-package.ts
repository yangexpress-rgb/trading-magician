import {
  dealsBeforeFirstDate,
  earningsBeforeFirstDate,
  estimateWorkload,
  optionsBeforeFirstDate,
  needsOptionsHistory,
  planMachineSeries,
  planVolTargetSeries,
  planProcessSeries,
  planSeries,
  ratesBeforeFirstDate,
  shortBeforeFirstDate,
  watchOnlyInstruments,
  bracketCapabilityProblem,
  sealedYearsProblem,
  workloadProblem,
  WORK_PACKAGE_VERSION,
  type SeriesPlan,
  type BacktestWorkPackage,
  type InstrumentRef,
  type MembershipCoverage,
} from '@tm/backtest';
import {
  instrumentRefs,
  loadEventData,
  loadMlPredictions,
  loadOptionSignals,
  type Database,
  type RunWork,
  type Transaction,
} from '@tm/db';
import {
  eventInstruments,
  fundamentalInstruments,
  listMembers,
  mlReads,
  optionInstruments,
  optionsSettings,
  UnsupportedBarRequestError,
  type BuiltinUniverse,
  type MembershipSpan,
} from '@tm/domain';
import { NO_COMPANY_FEED, type FundamentalsLoader } from './fundamentals';

/**
 * The Railway side of one back-test code path (N814, ADR 0223 B): everything a
 * claimed run reads from Core before its bars, gathered into a work package.
 * `runWorkPackage` (@tm/backtest) then loads the bars and simulates, on the
 * worker with its provider or on the Studio with its local store.
 */

export interface WorkPackageCore {
  db: Database;
  userId: string;
  inTenant: <T>(fn: (tx: Transaction) => Promise<T>) => Promise<T>;
  /** Resolves a built-in stock group (Design v1.2 item 1, ADR 0080; N324 for its history). */
  resolveUniverse?: (
    userId: string,
    group: BuiltinUniverse,
    /** N1001: `historicalOnly` reads the member history only, and fails outside it. */
    range?: { from: string; to: string; historicalOnly?: boolean },
  ) => Promise<{
    ids: string[];
    warnings: string[];
    spans?: Map<string, MembershipSpan[]>;
    coverage?: Omit<MembershipCoverage, 'priceable'>;
  }>;
  fundamentals?: FundamentalsLoader;
  /**
   * Most estimated bars a run may hold (ADR 0081), or the limit for a run's plan: the Mac
   * Studio's hand-over gives hourly workloads more room (N1003).
   */
  maxBars?: number | ((plans: readonly SeriesPlan[]) => number);
  /** Starts a stage of the run's log; the returned function ends it with its counts. */
  stage: (name: string) => (counts?: Record<string, unknown>) => unknown;
  /** While filings load, so a long read keeps the lease. */
  onProgress: () => Promise<void>;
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

/**
 * Builds a claimed run's work package from Core. Problems that stop a run
 * before its bars (an unresolvable group, no picked members, too many bars)
 * throw as they always did; problems the signal reads find are kept in
 * `problem` and thrown by `runWorkPackage` after the bars, where they used
 * to be found.
 */
export async function buildWorkPackage(
  core: WorkPackageCore,
  runId: string,
  work: RunWork,
): Promise<BacktestWorkPackage> {
  const { stage } = core;
  const base = {
    version: WORK_PACKAGE_VERSION,
    runId,
    inputs: work.inputs,
    definition: work.definition,
  };
  if (work.volTarget) {
    // A vol-target run (N994): daily bars of the 1× and 3× instruments.
    const done = stage('plan_series');
    const plans = planVolTargetSeries(work.volTarget, work.inputs);
    done({ ...estimateWorkload(plans) });
    const tooBig = workloadProblem(plans, limitFor(core.maxBars, plans));
    if (tooBig) throw new UnsupportedBarRequestError(tooBig);
    return {
      ...base,
      volTarget: work.volTarget,
      instruments: work.instruments,
      members: [],
      plans,
      universeWarnings: [],
      readWarnings: [],
    };
  }
  if (work.machine) {
    // A state machine's run (ADR 0124 P3b): daily bars for the rows and targets.
    const done = stage('plan_series');
    const plans = planMachineSeries(work.machine, work.inputs);
    done({ ...estimateWorkload(plans) });
    const tooBig = workloadProblem(plans, limitFor(core.maxBars, plans));
    if (tooBig) throw new UnsupportedBarRequestError(tooBig);
    return {
      ...base,
      machine: work.machine,
      instruments: work.instruments,
      members: [],
      plans,
      universeWarnings: [],
      readWarnings: [],
    };
  }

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
  let done = stage('resolve_universe');
  if (trade.kind === 'group' && trade.universe.type === 'builtin') {
    if (!core.resolveUniverse)
      throw new UnsupportedBarRequestError('This worker cannot resolve built-in stock groups');
    const resolved = await core.resolveUniverse(core.userId, trade.universe.id, {
      from: work.inputs.from,
      to: work.inputs.to,
      ...(trade.universe.historicalOnly ? { historicalOnly: true } : {}),
    });
    members = resolved.ids;
    memberSpans = resolved.spans;
    if (resolved.coverage) membership = resolved.coverage;
    universeWarnings.push(...resolved.warnings);
    const refs = await core.inTenant((tx) => instrumentRefs(tx, members));
    for (const [id, ref] of refs) instruments.set(id, ref);
  }
  // Only the members picked for this run (N235); the rest of the group is left out.
  if (work.inputs.symbols && trade.kind === 'group') {
    const missing = members.filter((id) => !instruments.has(id));
    if (missing.length > 0) {
      const refs = await core.inTenant((tx) => instrumentRefs(tx, missing));
      for (const [id, ref] of refs) instruments.set(id, ref);
    }
    const narrowed = pickMembers(members, work.inputs.symbols, (id) => instruments.get(id)?.symbol);
    if (narrowed.members.length === 0)
      throw new UnsupportedBarRequestError(
        narrowed.warning ?? 'No picked instruments are in the group',
      );
    members = narrowed.members;
    if (membership) membership = { ...membership, members: members.length };
    if (narrowed.warning) universeWarnings.push(narrowed.warning);
  }
  done({ members: members.length, warnings: universeWarnings.length });
  done = stage('plan_series');
  // An options process reads its underlying's daily bars, split-adjusted only (ADR 0132).
  const plans = work.definition.process
    ? planProcessSeries(work.definition, work.inputs)
    : planSeries(work.definition, work.inputs, members, watchOnlyInstruments(instruments));
  done({ ...estimateWorkload(plans) });
  // Too much price data crashes the worker part way through loading (ADR 0081).
  const tooBig = workloadProblem(plans, limitFor(core.maxBars, plans));
  if (tooBig) throw new UnsupportedBarRequestError(tooBig);
  // N1000: a sealed research family's days are never read, warm-up included.
  const sealed = sealedYearsProblem(work.definition, work.inputs, plans);
  if (sealed) throw new UnsupportedBarRequestError(sealed);
  // N1005: bracket execution runs only once every part its rules need is built.
  const unbuilt = bracketCapabilityProblem(work.definition);
  if (unbuilt) throw new UnsupportedBarRequestError(unbuilt);

  const pkg: BacktestWorkPackage = {
    ...base,
    instruments,
    members,
    ...(memberSpans ? { memberSpans } : {}),
    ...(membership ? { membership } : {}),
    plans,
    universeWarnings,
    readWarnings: [],
  };
  if (needsOptionsHistory(pkg)) {
    const settings = optionsSettings();
    pkg.optionsSettings = { enabled: settings.enabled, fillSlippagePct: settings.fillSlippagePct };
  }
  try {
    await readSignals(core, pkg);
  } catch (error) {
    // A data problem is named after the bars' own, as before N814.
    if (!(error instanceof UnsupportedBarRequestError)) throw error;
    pkg.problem = error.message;
  }
  return pkg;
}

/** The run's non-bar reads, in the order the worker has always made them. */
async function readSignals(core: WorkPackageCore, pkg: BacktestWorkPackage): Promise<void> {
  const { stage, db } = core;
  const { definition, members, instruments, inputs } = pkg;
  let done = stage('load_fundamentals');
  const companies = fundamentalInstruments(definition, members);
  if (companies.length > 0) {
    if (!core.fundamentals) throw new UnsupportedBarRequestError(NO_COMPANY_FEED);
    const loaded = await core.fundamentals(
      core.userId,
      companies.flatMap((id) => {
        const ref = instruments.get(id);
        return ref ? [{ id, symbol: ref.symbol }] : [];
      }),
      { onProgress: core.onProgress },
    );
    pkg.fundamentals = loaded.byId;
    pkg.readWarnings.push(...loaded.warnings);
  }
  done({ companies: companies.length });
  // End-of-day options signals (options data brief v2 §5.3), read point in time by the engine.
  done = stage('load_options');
  const underlyings = optionInstruments(definition, members);
  if (underlyings.length > 0) {
    pkg.options = await loadOptionSignals(db, underlyings);
    for (const id of underlyings) {
      // A Selection member without options data just reads unknown; a named underlying fails.
      if (members.includes(id)) continue;
      const problem = optionsBeforeFirstDate(
        instruments.get(id)?.symbol ?? 'this instrument',
        pkg.options.get(id),
        inputs.to,
      );
      if (problem) throw new UnsupportedBarRequestError(problem);
    }
  }
  done({ underlyings: underlyings.length });
  // Earnings, deals and rates (free data feeds brief v1 §6), read point in time by the engine.
  done = stage('load_events');
  const eventReads = eventInstruments(definition, members);
  if (eventReads.size > 0) {
    const events = await loadEventData(db, eventReads);
    pkg.events = events;
    for (const [id, metrics] of eventReads) {
      // A Selection member without event data just reads unknown; a named stock fails.
      if (members.includes(id)) continue;
      const symbol = instruments.get(id)?.symbol ?? 'this instrument';
      const reads = [...metrics];
      const problem =
        (reads.some((m) => m.startsWith('earnings.') && m !== 'earnings.next_earnings_days')
          ? earningsBeforeFirstDate(symbol, events, id, inputs.to)
          : undefined) ??
        (reads.some((m) => m.startsWith('deals.'))
          ? dealsBeforeFirstDate(events, inputs.to)
          : undefined) ??
        reads
          .filter((m) => m.startsWith('rates.'))
          .map((m) => ratesBeforeFirstDate(events, inputs.to, m))
          .find((p) => p !== undefined) ??
        (reads.some((m) => m.startsWith('short.'))
          ? shortBeforeFirstDate(symbol, events, id, inputs.to)
          : undefined);
      if (problem) throw new UnsupportedBarRequestError(problem);
    }
  }
  done({
    instruments: eventReads.size,
    metrics: [...new Set([...eventReads.values()].flatMap((m) => [...m]))],
    earningsReleases: pkg.events ? count(pkg.events.earnings) : 0,
    calendarRows: pkg.events ? count(pkg.events.calendar) : 0,
  });
  // Stored model scores (ML brief v1 §8): signal reads, outside the bar plan and its cap.
  done = stage('load_ml');
  const mlWanted = mlReads(definition, members);
  if (mlWanted.size > 0) {
    const ml = await loadMlPredictions(db, mlWanted);
    pkg.ml = ml;
    for (const [key, ids] of mlWanted) {
      const byId = ml.get(key);
      const dates = [...(byId?.values() ?? [])].flatMap((l) => l.map((p) => p.asOf)).sort();
      const first = dates[0];
      if (!first || first > inputs.to)
        throw new UnsupportedBarRequestError(
          first
            ? `Model ${key} has no scores before ${first}`
            : `Model ${key} has no stored scores yet`,
        );
      if (first > inputs.from)
        pkg.readWarnings.push(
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
}

/** Rows held across a map of lists (a count for the stage log). */
function count(map: ReadonlyMap<string, readonly unknown[]>): number {
  let n = 0;
  for (const list of map.values()) n += list.length;
  return n;
}

/** N1003: the bar limit a run's plan gets: the runner's number, its rule, or the default. */
function limitFor(
  maxBars: WorkPackageCore['maxBars'],
  plans: readonly SeriesPlan[],
): number | undefined {
  return typeof maxBars === 'function' ? maxBars(plans) : maxBars;
}
