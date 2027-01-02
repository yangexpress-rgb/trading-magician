import {
  BACKTEST_INTERVAL_NAMES,
  MAX_RANGE_DAYS,
  RANGE_LIMIT_WORDS,
  matchingBacktestInterval,
  planProcessSeries,
  planMachineSeries,
  planSeries,
  strategyInstruments,
  bracketCapabilityProblem,
  pinnedBracketInputs,
  sealedYearsProblem,
  workloadProblem,
  studioMaxBars,
  MAX_BACKTEST_BARS,
  backtestDataEra,
  type BacktestDataEra,
  type BacktestInputs,
  type BacktestLookback,
  type BacktestMetrics,
  type BacktestResult,
  type PositionTimelineRow,
  runOutcome,
  type RunOutcome,
  type StoredMarketComparison,
  storedOutcome,
  supersededRuns,
  summaryOutcome,
  TIMELINE_PAGE_ROWS,
  TRACE_PAGE_ROWS,
  type GroupTraceRow,
  type SessionTraceRow,
  type InstrumentRef,
  type CapitalSource,
  runFailure,
  type RunFailure,
  provenanceKey,
  runProvenance,
  type Provenance,
  needsOptionsHistory,
  planVolTargetSeries,
} from '@tm/backtest';
import {
  listMembers,
  machineCarrier,
  machineInstruments,
  parseAnyDefinition,
  stockGroup,
  historicalOnlyProblem,
  isPointInTimeGroup,
  membersDuring,
  validateMachine,
  validateStrategy,
  validateVolTarget,
  volTargetCarrier,
  volTargetInstruments,
  type MachineDefinition,
  type VolTargetDefinition,
  type StrategyDefinition,
  capitalOf,
  DEFAULT_INITIAL_CAPITAL,
  initialCapitalProblem,
  normaliseCapital,
  BACKTEST_RUNS_DESPITE,
} from '@tm/domain';
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { isPlatformAdmin } from './admin';
import { recordAudit } from './audit';
import type { Database, Transaction } from './client';
import { assertWithinLimit, PlanLimitError } from './entitlements';
import {
  backtestRunnerStatus,
  startBarLimit,
  backtestWaitingFor,
  type BacktestRunsOn,
  type BacktestWaitingFor,
  studioServes,
} from './backtest-studio';
import {
  backtestPositionPages,
  backtestTracePages,
  backtestRuns,
  backtestTrades,
  instruments,
  strategyRuntimes,
  strategyVersions,
} from './schema';
import {
  accountGuardrails,
  isAllocationDefinition,
  isMachineDefinition,
  isVolTargetDefinition,
  loadValidationContext,
  pinDraftVersion,
  StrategyError,
} from './strategies';
import type { ResearchTx } from './research';

/**
 * Back-test runs (Design v1.0 §7, §13.3, §14.2; ADR 0009).
 *
 * The web app queues a run inside the user's tenant. A worker claims the oldest
 * runnable run with `claimBacktestRun` (a SECURITY DEFINER function using
 * `FOR UPDATE SKIP LOCKED`), which hands back only the run and tenant ids. Every
 * other read and write happens inside `withTenant`, guarded by the lease owner,
 * so a worker that lost its lease can't overwrite the run.
 */

export type BacktestRunStatus = (typeof backtestRuns.$inferSelect)['status'];

/**
 * A queued run's data source until it completes; completeRun then stores the key
 * its data versions name (N788).
 */
export const BACKTEST_DATA_SOURCE = 'demo-history';

export interface BacktestRunSummary {
  id: string;
  strategyId: string;
  versionId: string;
  versionNo: number;
  definitionHash: string;
  status: BacktestRunStatus;
  inputs: BacktestInputs;
  dataSource: string;
  engineVersion: string | null;
  /**
   * The versions of the data the run read (one per series). N775 (spec Dec 18 Q5):
   * a list leaves them out unless asked, as a group run has thousands; the count stays.
   */
  dataVersions?: string[];
  dataVersionCount: number;
  metrics: BacktestMetrics | null;
  error: string | null;
  cancelRequested: boolean;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  /** N634: from createdAt; the run record keeps no feed of its own. */
  dataEra: BacktestDataEra;
  /**
   * N766: whether a completed run traded, or why not. Stored with the
   * headline metrics; runs from before it read only from their fill count.
   * Null for a run that has not completed.
   */
  outcome: RunOutcome | null;
  /**
   * N775 (spec Dec 18 Q4): a queued run's place in the queue, 1 = next; null
   * once it is no longer queued.
   */
  queuePosition: number | null;
  /** N775: a running run's last heartbeat; null before the first one. */
  progress: BacktestProgress | null;
  /**
   * N812: the runner that ran it (RUNNER_NAME) and the code commit it ran; null for a queued
   * run and for runs from before N812.
   */
  ranOn: string | null;
  ranCommit: string | null;
  /**
   * N820: a Studio run's companion commit, when the companion that claimed and ran it is not
   * the engine's checkout; ranCommit stays the engine's (parity compares it). Null on Railway.
   */
  runnerCommit: string | null;
  /**
   * N817: the "Back tests run on" setting the run was claimed under; null while queued and for
   * runs from before N817.
   */
  claimedUnder: BacktestRunsOn | null;
  /**
   * N817 (ADR 0223, decision 5): a Studio run's market-store version and data-through day,
   * beside ranOn; null for Railway runs.
   */
  storeVersion: string | null;
  dataThrough: string | null;
  /** N836: what the store read for this run before it started, with the days; null for nothing. */
  storeFetched: string | null;
  /**
   * N817: why a queued run waits while back tests run on the Mac Studio (waiting for it, or it
   * is offline); null otherwise, also for a run Railway takes (N836).
   */
  waitingFor: BacktestWaitingFor | null;
  /** N836: a correction to what the run recorded, shown beside it; null for nearly every run. */
  runNote: string | null;
  /**
   * N883 (ADR 0224): the run against the market; null while it is not computed (just finished,
   * or from before N883). A list leaves out the chart's line.
   */
  vsMarket: StoredMarketComparison | null;
  /** N785 (spec Dec 18 P2-6): a failed run's cause and whether it was retried; else null. */
  failure: RunFailure | null;
  /** N788 (spec Dec 18 P2-9): where the run's data came from, as one label. */
  provenance: Provenance;
  /**
   * N802: the newest completed run with the same rules and inputs, when it is a later one; null
   * for the run whose figures stand. Lists and single runs carry it.
   */
  supersededBy: SupersededBy | null;
  /** N995 (ADR 0257): the Mass Test set the run belongs to; null for a single run. */
  massTest: MassTestPlace | null;
}

/** N995: a run's place in its Mass Test set. */
export interface MassTestPlace {
  id: string;
  /** 1 is the latest period. */
  run: number;
  runs: number;
  /** Each run's length, a look-back such as `1y`. */
  each: BacktestLookback;
}

/** N802: the later run whose figures stand in place of this one's. */
export interface SupersededBy {
  id: string;
  createdAt: Date;
}

/** N775: what a running back test last reported. */
export interface BacktestProgress {
  /** N949: `waiting_update` while a Studio run waits for its store's update to end. */
  stage: 'loading' | 'simulating' | 'saving' | 'waiting_update';
  /** With `waiting_update`: the symbols the run waits for. */
  symbols?: string[] | undefined;
  /** Bars stepped through, and the run's total; 0 of 0 while loading. */
  done: number;
  total: number;
  /** When the worker reported it (ISO). */
  at: string;
}

/** What the results view needs besides the trade list. */
export type BacktestRunResult = Omit<BacktestResult, 'trades' | 'metrics'>;

export interface BacktestRunDetail extends BacktestRunSummary {
  /** A single run always has its data versions (N775 leaves them out of lists only). */
  dataVersions: string[];
  result: BacktestRunResult | null;
}

export interface BacktestTradeRow {
  cycle: number;
  status: 'closed' | 'open' | 'aborted';
  entryTime: Date | null;
  exitTime: Date | null;
  grossPnl: string;
  costs: string;
  netPnl: string;
  returnPct: string | null;
  legs: BacktestResult['trades'][number]['legs'];
  /** Why the cycle exited; absent on runs from before v1.2. */
  exitReason?: BacktestResult['trades'][number]['exitReason'];
  /** Two-sided strategies (v1.2 item 8). */
  direction?: 'long' | 'short';
  group?: string;
  /** Risk-based sizing and ATR stop (v1.2 item 9). */
  sizing?: BacktestResult['trades'][number]['sizing'];
  atrStop?: BacktestResult['trades'][number]['atrStop'];
  expectedMove?: BacktestResult['trades'][number]['expectedMove'];
}

const summaryColumns = {
  id: backtestRuns.id,
  strategyId: backtestRuns.strategyId,
  versionId: backtestRuns.versionId,
  versionNo: strategyVersions.versionNo,
  definitionHash: backtestRuns.definitionHash,
  status: backtestRuns.status,
  inputs: backtestRuns.inputs,
  dataSource: backtestRuns.dataSource,
  engineVersion: backtestRuns.engineVersion,
  dataVersions: backtestRuns.dataVersions,
  dataVersionCount: sql<number>`coalesce(cardinality(${backtestRuns.dataVersions}), 0)::int`,
  metrics: backtestRuns.summary,
  error: backtestRuns.error,
  cancelRequested: backtestRuns.cancelRequested,
  createdAt: backtestRuns.createdAt,
  startedAt: backtestRuns.startedAt,
  finishedAt: backtestRuns.finishedAt,
  // N775: only a queued run has a place; the function shows a caller only its own.
  queuePosition: sql<number | null>`case when ${backtestRuns.status} = 'queued'
    then backtest_queue_position(${backtestRuns.id}) end`,
  progress: backtestRuns.progress,
  ranOn: backtestRuns.ranOn,
  ranCommit: backtestRuns.ranCommit,
  runnerCommit: backtestRuns.runnerCommit,
  claimedUnder: backtestRuns.claimedUnder,
  storeVersion: backtestRuns.storeVersion,
  dataThrough: backtestRuns.dataThrough,
  storeFetched: backtestRuns.storeFetched,
  runNote: backtestRuns.runNote,
  vsMarket: sql<StoredMarketComparison | null>`${backtestRuns.vsMarket} #- '{window,line}'`,
  railwayOnly: backtestRuns.railwayOnly,
  pinnedRunner: backtestRuns.pinnedRunner,
  attempts: backtestRuns.attempts,
  massTestId: backtestRuns.massTestId,
  massTestRun: backtestRuns.massTestRun,
  massTestRuns: backtestRuns.massTestRuns,
  massTestEach: backtestRuns.massTestEach,
};

type SummaryRow = Omit<
  BacktestRunSummary,
  | 'inputs'
  | 'metrics'
  | 'dataEra'
  | 'outcome'
  | 'progress'
  | 'failure'
  | 'provenance'
  | 'supersededBy'
  | 'claimedUnder'
  | 'waitingFor'
  | 'massTest'
> & {
  massTestId: string | null;
  massTestRun: number | null;
  massTestRuns: number | null;
  massTestEach: string | null;
  inputs: unknown;
  metrics: unknown;
  progress: unknown;
  attempts: number;
  claimedUnder: string | null;
  railwayOnly: boolean;
  pinnedRunner: string | null;
};

/** The stored summary: the headline metrics, with the run's outcome beside them (N766). */
type StoredSummary = BacktestMetrics & { outcome?: RunOutcome };

const toSummary = ({
  attempts,
  railwayOnly: _railwayOnly,
  pinnedRunner: _pinnedRunner,
  massTestId,
  massTestRun,
  massTestRuns,
  massTestEach,
  ...r
}: SummaryRow): BacktestRunSummary => {
  void _railwayOnly;
  void _pinnedRunner;
  const stored = r.metrics as StoredSummary | null;
  const { outcome, ...metrics } = stored ?? ({} as StoredSummary);
  return {
    ...r,
    claimedUnder:
      r.claimedUnder === 'studio' || r.claimedUnder === 'railway' ? r.claimedUnder : null,
    waitingFor: null,
    failure: r.status === 'failed' ? runFailure(r.error, attempts) : null,
    inputs: r.inputs as BacktestInputs,
    metrics: stored ? metrics : null,
    dataEra: backtestDataEra(r.createdAt),
    provenance: runProvenance({
      dataSource: r.dataSource,
      dataVersions: r.dataVersions,
      createdAt: r.createdAt,
      inputs: r.inputs as BacktestInputs,
    }),
    outcome:
      r.status !== 'completed' || !stored
        ? null
        : outcome
          ? storedOutcome(outcome, stored)
          : summaryOutcome(stored),
    queuePosition: r.queuePosition === null ? null : Number(r.queuePosition),
    // A heartbeat only means something while the run is running.
    progress: r.status === 'running' ? ((r.progress as BacktestProgress | null) ?? null) : null,
    supersededBy: null,
    massTest:
      massTestId && massTestRun !== null && massTestRuns !== null && massTestEach
        ? {
            id: massTestId,
            run: massTestRun,
            runs: massTestRuns,
            each: massTestEach as BacktestLookback,
          }
        : null,
  };
};

/**
 * N817: the runs, each saying why it waits when it is queued while back tests run on the Mac
 * Studio. The setting is read once, and only when a run is queued.
 */
async function summarise(tx: Transaction, rows: SummaryRow[]): Promise<BacktestRunSummary[]> {
  const runs = rows.map(toSummary);
  if (!runs.some((r) => r.status === 'queued')) return runs;
  const status = await backtestRunnerStatus(tx);
  return runs.map((r, i) =>
    r.status === 'queued'
      ? {
          ...r,
          waitingFor: backtestWaitingFor(
            {
              status: r.status,
              railwayOnly: rows[i]?.railwayOnly ?? false,
              pinnedRunner: rows[i]?.pinnedRunner ?? null,
            },
            status,
          ),
        }
      : r,
  );
}

/** Marks each run that a later one replaces; `runs` holds the strategy's newest runs. */
function withSuperseded(runs: BacktestRunSummary[]): BacktestRunSummary[] {
  const by = supersededRuns(runs);
  return runs.map((r) => {
    const later = by.get(r.id);
    return later ? { ...r, supersededBy: { id: later.id, createdAt: later.createdAt } } : r;
  });
}

function selectRuns(tx: Transaction) {
  return tx
    .select(summaryColumns)
    .from(backtestRuns)
    .innerJoin(strategyVersions, eq(strategyVersions.id, backtestRuns.versionId));
}

/** N775: the list's columns without the data versions themselves. */
const { dataVersions: _dataVersions, ...listColumns } = summaryColumns;
void _dataVersions;

// ---------------------------------------------------------------------------
// Requests from the app

/**
 * Queues a back test of the strategy's current draft, pinned to an immutable
 * version. Blocked while validation has errors, and by the plan's limits on
 * concurrent and daily runs (ADR 0022).
 */
export async function startBacktest(
  tx: Transaction,
  userId: string,
  strategyId: string,
  inputs: BacktestInputs,
  /** N824: a platform admin's run pinned to the Mac Studio whatever the setting (parity). */
  options: { pinnedRunner?: 'studio'; massTest?: MassTestPlace } = {},
): Promise<BacktestRunDetail> {
  if (options.pinnedRunner && !(await isPlatformAdmin(tx))) {
    throw new StrategyError(
      'invalid_state',
      'Only a platform admin can send a back test to the Mac Studio',
    );
  }
  // One request at a time per user, so the limits below can't be raced.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('backtest:' || ${userId}))`);

  const pinned = await pinDraftVersion(tx, userId, strategyId);
  if (pinned.row.archivedAt) {
    throw new StrategyError('invalid_state', 'Restore this strategy before back testing it');
  }
  // A state machine runs on daily bars over at most 5 years (ADR 0124 P3b, O265).
  const stored = pinned.definition;
  const machine = isMachineDefinition(stored) ? stored : undefined;
  const volTarget = isVolTargetDefinition(stored) ? stored : undefined;
  const rules = isAllocationDefinition(stored) ? undefined : stored;
  const validation = machine
    ? validateMachine(machine, await loadValidationContext(tx))
    : volTarget
      ? validateVolTarget(volTarget, await loadValidationContext(tx))
      : validateStrategy(rules as StrategyDefinition, await loadValidationContext(tx));
  // N1005: an error that only paper and live are held to (bracket execution) doesn't stop it.
  if (validation.errors.some((e) => !BACKTEST_RUNS_DESPITE.has(e.code))) {
    throw new StrategyError(
      'transition_blocked',
      'Fix the problems listed under Validation before running a back test',
      { reason: 'validation_errors', details: [], validation },
    );
  }

  // N783 (spec Dec 18 P1-4): a capital sent for this run is used for this run only (never
  // saved); without one the run takes the strategy's initial capital, else its allocation,
  // else its account's equity, else $10,000, and says which.
  if (inputs.capitalSource === 'override') {
    const problem = initialCapitalProblem(inputs.initialCapital);
    if (problem) throw inputsError('initialCapital', problem);
  }
  const capital =
    inputs.capitalSource === 'override'
      ? { amount: normaliseCapital(inputs.initialCapital), source: 'override' as const }
      : await backtestCapital(tx, strategyId, stored);
  const atCapital = { ...inputs, initialCapital: capital.amount, capitalSource: capital.source };
  // N1005: a bracket strategy's pinned research costs are the run's, and are stored with it.
  const runInputs =
    machine || volTarget
      ? fitMachineInputs(atCapital)
      : pinnedBracketInputs(
          rules as StrategyDefinition,
          await fitInputs(tx, rules as StrategyDefinition, atCapital),
        );
  // Refuse a run too big for the worker before it is queued (ADR 0081).
  const plans = machine
    ? planMachineSeries(machine, runInputs)
    : volTarget
      ? planVolTargetSeries(volTarget, runInputs)
      : rules?.process
        ? planProcessSeries(rules, runInputs)
        : planSeries(
            rules as StrategyDefinition,
            runInputs,
            plannedMembers(rules as StrategyDefinition, runInputs),
          );
  // N1001: historical members only fail here, before the run is queued, outside the history.
  const universe =
    !machine && !volTarget && rules?.trade.kind === 'group' ? rules.trade.universe : undefined;
  if (universe?.type === 'builtin' && universe.historicalOnly) {
    const problem = historicalOnlyProblem(universe.id, runInputs.from, runInputs.to);
    if (problem)
      throw new StrategyError('invalid_state', problem, { reason: 'historical_members' });
  }
  // N1000: a sealed research family's days are never read, warm-up included.
  const sealed =
    machine || volTarget ? undefined : sealedYearsProblem(rules ?? undefined, runInputs, plans);
  if (sealed) throw new StrategyError('invalid_state', sealed, { reason: 'sealed_years' });
  // N1005: bracket execution runs only once every part its rules need is built.
  const unbuilt = machine || volTarget ? undefined : bracketCapabilityProblem(rules ?? undefined);
  if (unbuilt) throw new StrategyError('invalid_state', unbuilt, { reason: 'bracket_not_built' });

  const optionsLegs = needsOptionsHistory({
    definition: machine
      ? machineCarrier(machine)
      : volTarget
        ? volTargetCarrier(volTarget)
        : (rules as StrategyDefinition),
    ...(machine ? { machine } : {}),
    ...(volTarget ? { volTarget } : {}),
  });
  const reads = {
    optionsLegs,
    series: plans.map((p) => ({ interval: p.spec.interval, from: p.from })),
  };
  // N994: the Studio's companion runs the engine of its own install, which has no vol-target
  // engine until it is updated, so these runs go to Railway's worker whatever the setting.
  if (options.pinnedRunner && volTarget) {
    throw new StrategyError(
      'invalid_state',
      'A vol-target back test runs on Railway until the Mac Studio’s runner has the vol-target engine',
    );
  }
  if (options.pinnedRunner && !studioServes(reads, true)) {
    throw new StrategyError(
      'invalid_state',
      'This back test can’t run on the Mac Studio: its store has no bars of a size it reads',
    );
  }
  // Refuse a run too big for its runner before it is queued (ADR 0081). N1003: an hourly
  // workload headed for the Mac Studio may hold STUDIO_HOURLY_MAX_BARS; Railway keeps its limit.
  const railwayOnly = !options.pinnedRunner && (volTarget !== undefined || !studioServes(reads));
  const maxBars =
    machine || volTarget || studioMaxBars(plans) <= MAX_BACKTEST_BARS
      ? MAX_BACKTEST_BARS
      : startBarLimit(plans, {
          pinnedRunner: options.pinnedRunner ?? null,
          railwayOnly,
          runsOn: (await backtestRunnerStatus(tx)).runsOn,
        });
  const tooBig = workloadProblem(plans, maxBars);
  if (tooBig) throw new StrategyError('invalid_state', tooBig);

  await assertWithinLimit(tx, userId, 'concurrentBacktests');
  await assertWithinLimit(tx, userId, 'backtestRunsPerDay');

  const [run] = await tx
    .insert(backtestRuns)
    .values({
      userId,
      strategyId,
      versionId: pinned.versionId,
      definitionHash: pinned.row.draftHash,
      inputs: runInputs,
      dataSource: BACKTEST_DATA_SOURCE,
      optionsLegs,
      // N836: what the Mac Studio's store cannot serve goes to Railway, whatever the setting.
      railwayOnly,
      pinnedRunner: options.pinnedRunner ?? null,
      ...(options.massTest
        ? {
            massTestId: options.massTest.id,
            massTestRun: options.massTest.run,
            massTestRuns: options.massTest.runs,
            massTestEach: options.massTest.each,
          }
        : {}),
      createdBy: userId,
    })
    .returning({ id: backtestRuns.id });
  if (!run) throw new Error('Failed to queue back test');
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'backtest.requested',
    resourceType: 'backtest_run',
    resourceId: run.id,
    afterRef: pinned.row.draftHash,
    context: {
      strategyId,
      versionId: pinned.versionId,
      versionNo: pinned.versionNo,
      ...(options.pinnedRunner ? { pinnedRunner: options.pinnedRunner } : {}),
      ...(options.massTest ? { massTest: options.massTest } : {}),
    },
  });
  return getBacktest(tx, run.id);
}

/**
 * N783 (spec Dec 18 P1-4): the capital a back test runs at when the request names none, and
 * where it came from: the strategy's own initial capital; else its allocation, the starting
 * capital of its run that isn't stopped; else the current equity of the account it last ran
 * on (the broker's, else the app's latest valuation, else the starting equity); else $10,000.
 */
export async function backtestCapital(
  tx: Transaction,
  strategyId: string,
  stored: { initialCapital?: string | undefined },
): Promise<{ amount: string; source: CapitalSource }> {
  if (stored.initialCapital) return { amount: capitalOf(stored), source: 'strategy' };
  const [run] = await tx
    .select({
      status: strategyRuntimes.status,
      accountId: strategyRuntimes.accountId,
      capital: strategyRuntimes.startingCapital,
    })
    .from(strategyRuntimes)
    .where(eq(strategyRuntimes.strategyId, strategyId))
    .orderBy(sql`${strategyRuntimes.status} = 'stopped'`, desc(strategyRuntimes.createdAt))
    .limit(1);
  if (run && run.status !== 'stopped')
    return { amount: normaliseCapital(run.capital), source: 'allocation' };
  if (run?.accountId) {
    const { equity } = await accountGuardrails(tx, run.accountId);
    if (equity && Number(equity) >= 100 && !initialCapitalProblem(normaliseCapital(equity)))
      return { amount: normaliseCapital(equity), source: 'account' };
  }
  return { amount: DEFAULT_INITIAL_CAPITAL, source: 'default' };
}

/** A field problem in a back test request, shaped like the request's own checks. */
function inputsError(path: string, message: string): StrategyError {
  return new StrategyError('invalid_definition', 'Some back test inputs need attention', [
    { code: 'custom', path: [path], message, input: undefined },
  ]);
}

/**
 * The inputs a run keeps (ADR 0082): bars at the strategy's own size (N233),
 * whatever the request sent, within that size's longest range; and, for a
 * group, only members of it (N235).
 */
/** A state machine's back test: daily bars, at most 11 years (N708), no member picks (ADR 0124 P3b). */
export function fitMachineInputs(inputs: BacktestInputs): BacktestInputs {
  const days = (Date.parse(inputs.to) - Date.parse(inputs.from)) / 86_400_000;
  if (days > MAX_RANGE_DAYS['1d'])
    throw inputsError(
      'lookback',
      `A state machine checks daily bars, so a back test can cover at most ${RANGE_LIMIT_WORDS['1d']}`,
    );
  if (inputs.symbols)
    throw inputsError(
      'symbols',
      'Only a strategy that trades a group can test some of its members',
    );
  return { ...inputs, interval: '1d' };
}

/** Members a 1-minute back test of a group may test at once (N945). */
export const ONE_MINUTE_GROUP_MAX = 10;

export async function fitInputs(
  tx: Transaction,
  definition: StrategyDefinition,
  inputs: BacktestInputs,
): Promise<BacktestInputs> {
  const { interval } = matchingBacktestInterval(definition);
  const days = (Date.parse(inputs.to) - Date.parse(inputs.from)) / 86_400_000;
  if (days > MAX_RANGE_DAYS[interval]) {
    const most = RANGE_LIMIT_WORDS[interval];
    throw inputsError(
      'lookback',
      `This strategy checks ${BACKTEST_INTERVAL_NAMES[interval].toLowerCase()} bars, so a back test can cover at most ${most}`,
    );
  }
  const { symbols, ...rest } = inputs;
  // 1-minute runs (N945, ADR 0238) hold 390 bars a stock a day: a group tests a few members.
  if (
    interval === '1m' &&
    definition.trade.kind === 'group' &&
    (symbols === undefined || new Set(symbols).size > ONE_MINUTE_GROUP_MAX)
  )
    throw inputsError(
      'symbols',
      `This strategy reads 1-minute bars, so a back test of its group can test at most ${ONE_MINUTE_GROUP_MAX} members: pick them under Symbols`,
    );
  if (!symbols) return { ...rest, interval };
  const trade = definition.trade;
  if (trade.kind !== 'group') {
    throw inputsError(
      'symbols',
      'Only a strategy that trades a group can test some of its members',
    );
  }
  const picked = [...new Set(symbols.map((s) => s.toUpperCase()))];
  let inGroup: (symbol: string) => boolean;
  if (trade.universe.type === 'builtin' && isPointInTimeGroup(trade.universe.id)) {
    // N1001 (ADR 0262): a group with a member history takes picks that were members on some
    // day of the run, under their own symbol or the one they trade under now, not today's list.
    const during = membersDuring(trade.universe.id, rest.from, rest.to);
    inGroup = (s) => during.has(s);
  } else if (trade.universe.type === 'builtin') {
    const group = stockGroup(trade.universe.id).members;
    inGroup = (s) => group.has(s);
  } else {
    const refs = await instrumentRefs(tx, listMembers(definition));
    const members = new Set([...refs.values()].map((r) => r.symbol.toUpperCase()));
    inGroup = (s) => members.has(s);
  }
  const outside = picked.filter((s) => !inGroup(s));
  if (outside.length > 0) {
    throw inputsError(
      'symbols',
      `Not in this strategy's group: ${outside.slice(0, 10).join(', ')}${outside.length > 10 ? '…' : ''}`,
    );
  }
  return { ...rest, interval, symbols: picked };
}

/**
 * The members a run will test, for estimating its size before it is queued: a
 * list as stored, or one stand-in per stock of a built-in group (the worker
 * resolves the real ids, which can only be fewer).
 */
export function plannedMembers(def: StrategyDefinition, inputs?: BacktestInputs): string[] {
  // Only the picked members when the run tests some of the group (ADR 0082).
  if (inputs?.symbols && def.trade.kind === 'group')
    return inputs.symbols.map((s) => `planned:${s}`);
  const u = def.trade.kind === 'group' ? def.trade.universe : undefined;
  if (u?.type === 'builtin') return [...stockGroup(u.id).members].map((s) => `planned:${s}`);
  return listMembers(def);
}

export async function getBacktest(tx: Transaction, runId: string): Promise<BacktestRunDetail> {
  const [row] = await tx
    .select({ ...summaryColumns, vsMarket: backtestRuns.vsMarket, result: backtestRuns.result })
    .from(backtestRuns)
    .innerJoin(strategyVersions, eq(strategyVersions.id, backtestRuns.versionId))
    .where(eq(backtestRuns.id, runId));
  if (!row) throw new StrategyError('not_found', 'Back test not found');
  const { result, vsMarket, ...rest } = row;
  const summary = { ...rest, vsMarket: vsMarket as StoredMarketComparison | null };
  const [run] = await summarise(tx, [summary]);
  if (!run) throw new StrategyError('not_found', 'Back test not found');
  const later =
    run.status === 'completed'
      ? await tx
          .select({
            id: backtestRuns.id,
            status: backtestRuns.status,
            definitionHash: backtestRuns.definitionHash,
            inputs: backtestRuns.inputs,
            createdAt: backtestRuns.createdAt,
          })
          .from(backtestRuns)
          .where(
            and(
              eq(backtestRuns.strategyId, run.strategyId),
              eq(backtestRuns.definitionHash, run.definitionHash),
              eq(backtestRuns.status, 'completed'),
              gt(backtestRuns.createdAt, run.createdAt),
            ),
          )
      : [];
  const by = supersededRuns([
    run,
    ...later.map((l) => ({ ...l, inputs: l.inputs as BacktestInputs })),
  ]).get(run.id);
  return {
    ...run,
    supersededBy: by ? { id: by.id, createdAt: by.createdAt } : null,
    dataVersions: summary.dataVersions,
    result: (result ?? null) as BacktestRunResult | null,
  };
}

/** A strategy's runs, newest first. */
export async function listBacktests(
  tx: Transaction,
  strategyId: string,
  limit = 20,
  /** N775: each run's data versions too; left out by default (a group run has thousands). */
  options: { includeDataVersions?: boolean } = {},
): Promise<BacktestRunSummary[]> {
  if (options.includeDataVersions) {
    const rows = await selectRuns(tx)
      .where(eq(backtestRuns.strategyId, strategyId))
      .orderBy(desc(backtestRuns.createdAt), backtestRuns.massTestRun)
      .limit(limit);
    return withSuperseded(await summarise(tx, rows));
  }
  const rows = await tx
    .select(listColumns)
    .from(backtestRuns)
    .innerJoin(strategyVersions, eq(strategyVersions.id, backtestRuns.versionId))
    .where(eq(backtestRuns.strategyId, strategyId))
    // N995: a Mass Test's runs share one moment; the latest period comes first.
    .orderBy(desc(backtestRuns.createdAt), backtestRuns.massTestRun)
    .limit(limit);
  return withSuperseded(await summarise(tx, rows));
}

/** The latest completed run, for the activation gate (§7.4). */
export async function latestCompletedBacktest(
  tx: Transaction,
  strategyId: string,
): Promise<BacktestRunSummary | null> {
  const [row] = await selectRuns(tx)
    .where(and(eq(backtestRuns.strategyId, strategyId), eq(backtestRuns.status, 'completed')))
    .orderBy(desc(backtestRuns.finishedAt))
    .limit(1);
  return row ? toSummary(row) : null;
}

/**
 * A run's trades. They live in the Research Store (ADR 0115): pass its
 * tenant runner as `research`; without it they are read beside the run (the
 * single-database setup and tests). The run itself is checked in Core first.
 */
export async function listBacktestTrades(
  tx: Transaction,
  runId: string,
  research?: ResearchTx,
): Promise<BacktestTradeRow[]> {
  await getRunStatus(tx, runId);
  const read = (t: Transaction) => readTrades(t, runId);
  return research ? research(read) : read(tx);
}

async function readTrades(tx: Transaction, runId: string): Promise<BacktestTradeRow[]> {
  const rows = await tx
    .select({
      cycle: backtestTrades.cycle,
      status: backtestTrades.status,
      entryTime: backtestTrades.entryTime,
      exitTime: backtestTrades.exitTime,
      grossPnl: backtestTrades.grossPnl,
      costs: backtestTrades.costs,
      netPnl: backtestTrades.netPnl,
      returnPct: backtestTrades.returnPct,
      legs: backtestTrades.legs,
      exitReason: backtestTrades.exitReason,
      direction: backtestTrades.direction,
      entryGroup: backtestTrades.entryGroup,
      sizing: backtestTrades.sizing,
      atrStop: backtestTrades.atrStop,
      expectedMove: backtestTrades.expectedMove,
    })
    .from(backtestTrades)
    .where(eq(backtestTrades.runId, runId))
    .orderBy(backtestTrades.cycle);
  return rows.map(({ exitReason, direction, entryGroup, sizing, atrStop, expectedMove, ...r }) => ({
    ...r,
    ...(exitReason ? { exitReason } : {}),
    ...(direction ? { direction } : {}),
    ...(entryGroup ? { group: entryGroup } : {}),
    ...(sizing ? { sizing } : {}),
    ...(atrStop ? { atrStop } : {}),
    ...(expectedMove ? { expectedMove } : {}),
  })) as BacktestTradeRow[];
}

async function getRunStatus(tx: Transaction, runId: string) {
  const [row] = await tx
    .select({ status: backtestRuns.status, strategyId: backtestRuns.strategyId })
    .from(backtestRuns)
    .where(eq(backtestRuns.id, runId));
  if (!row) throw new StrategyError('not_found', 'Back test not found');
  return row;
}

/**
 * Cancels a run. A queued run ends at once; a running one is flagged and the
 * worker stops at its next checkpoint (or the queue ends it once its lease lapses).
 */
/**
 * N995 (ADR 0257): before a Mass Test queues its runs, checks that the whole set fits the plan's
 * limits on back tests waiting or running at once and on runs a day, so a set is queued whole or
 * not at all. Each run still checks again as it is queued, inside the same transaction.
 */
export async function assertMassTestFits(
  tx: Transaction,
  userId: string,
  runs: number,
): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('backtest:' || ${userId}))`);
  for (const limit of ['concurrentBacktests', 'backtestRunsPerDay'] as const) {
    try {
      await assertWithinLimit(tx, userId, limit, runs);
    } catch (e) {
      if (!(e instanceof PlanLimitError)) throw e;
      const used = e.details.used ?? 0;
      const what =
        limit === 'concurrentBacktests'
          ? `${used} of ${String(e.details.allowed)} are waiting or running now`
          : `${used} of ${String(e.details.allowed)} allowed today are used`;
      throw new PlanLimitError(`This Mass Test needs ${runs} back tests; ${what}.`, e.details);
    }
  }
}

/**
 * N995: stops a Mass Test set's runs that have not finished: queued ones are canceled at once,
 * running ones are asked to stop, as Cancel back test does for one run.
 */
export async function cancelMassTest(
  tx: Transaction,
  userId: string,
  massTestId: string,
): Promise<BacktestRunSummary[]> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(massTestId)) {
    throw new StrategyError('not_found', 'Mass Test not found');
  }
  const runs = await tx
    .select({ id: backtestRuns.id, status: backtestRuns.status })
    .from(backtestRuns)
    .where(eq(backtestRuns.massTestId, massTestId));
  if (runs.length === 0) throw new StrategyError('not_found', 'Mass Test not found');
  const open = runs.filter((r) => r.status === 'queued' || r.status === 'running');
  if (open.length === 0) {
    throw new StrategyError('invalid_state', 'Every back test of this Mass Test has finished');
  }
  for (const r of open) await cancelBacktest(tx, userId, r.id);
  const rows = await selectRuns(tx)
    .where(eq(backtestRuns.massTestId, massTestId))
    .orderBy(backtestRuns.massTestRun);
  return summarise(tx, rows);
}

export async function cancelBacktest(
  tx: Transaction,
  userId: string,
  runId: string,
): Promise<BacktestRunDetail> {
  const { status } = await getRunStatus(tx, runId);
  if (status === 'queued') {
    await tx
      .update(backtestRuns)
      .set({ status: 'canceled', cancelRequested: true, finishedAt: sql`now()` })
      .where(and(eq(backtestRuns.id, runId), eq(backtestRuns.status, 'queued')));
  } else if (status === 'running') {
    await tx
      .update(backtestRuns)
      .set({ cancelRequested: true })
      .where(and(eq(backtestRuns.id, runId), eq(backtestRuns.status, 'running')));
  } else {
    throw new StrategyError('invalid_state', 'This back test has already finished');
  }
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'backtest.cancel_requested',
    resourceType: 'backtest_run',
    resourceId: runId,
    context: { status },
  });
  return getBacktest(tx, runId);
}

// ---------------------------------------------------------------------------
// The worker's side

export interface ClaimedRun {
  runId: string;
  userId: string;
}

/** Claims the oldest runnable run across tenants, or returns null when there is none. */
export async function claimBacktestRun(
  db: Database,
  worker: string,
  options: { leaseSeconds: number; maxAttempts: number },
): Promise<ClaimedRun | null> {
  const rows = await db.execute<{ claimed_id: string; claimed_user: string }>(
    sql`select * from claim_backtest_run(${worker}, ${options.leaseSeconds}, ${options.maxAttempts})`,
  );
  const row = rows[0];
  return row ? { runId: row.claimed_id, userId: row.claimed_user } : null;
}

const ownedBy = (runId: string, worker: string) =>
  and(
    eq(backtestRuns.id, runId),
    eq(backtestRuns.leaseOwner, worker),
    eq(backtestRuns.status, 'running'),
  );

export interface RunWork {
  inputs: BacktestInputs;
  /** For a state machine, its carrier (no rules); the machine itself is in `machine`. */
  definition: StrategyDefinition;
  /** A state-machine run (ADR 0124 P3b): the worker runs `simulateMachine`. */
  machine?: MachineDefinition;
  /** A vol-target run (N994): the worker runs `simulateVolTarget`. */
  volTarget?: VolTargetDefinition;
  instruments: Map<string, InstrumentRef>;
  cancelRequested: boolean;
  /** Which attempt this is (1 for the first claim), for the worker's stage log. */
  attempts: number;
  /** 'studio' when an admin pinned the run to the Mac Studio (N824). */
  pinnedRunner: string | null;
}

/** Everything a claimed run needs, or null if this worker no longer holds it. */
export async function loadRunWork(
  tx: Transaction,
  runId: string,
  worker: string,
): Promise<RunWork | null> {
  const [row] = await tx
    .select({
      inputs: backtestRuns.inputs,
      definition: strategyVersions.definition,
      cancelRequested: backtestRuns.cancelRequested,
      attempts: backtestRuns.attempts,
      pinnedRunner: backtestRuns.pinnedRunner,
    })
    .from(backtestRuns)
    .innerJoin(strategyVersions, eq(strategyVersions.id, backtestRuns.versionId))
    .where(ownedBy(runId, worker));
  if (!row) return null;
  const parsed = parseAnyDefinition(row.definition);
  const machine = parsed.form === 'state_machine' ? parsed.definition : undefined;
  const volTarget = parsed.form === 'vol_target' ? parsed.definition : undefined;
  const definition =
    parsed.form === 'state_machine'
      ? machineCarrier(parsed.definition)
      : parsed.form === 'vol_target'
        ? volTargetCarrier(parsed.definition)
        : parsed.definition;
  // A built-in universe's members are resolved by the worker (Design v1.2 item 1).
  const ids = new Set<string>(
    machine
      ? machineInstruments(machine)
      : volTarget
        ? volTargetInstruments(volTarget)
        : strategyInstruments(definition, listMembers(definition)),
  );
  const rows =
    ids.size === 0
      ? []
      : await tx
          .select({
            id: instruments.id,
            symbol: instruments.symbol,
            assetClass: instruments.assetClass,
            lotSize: instruments.lotSize,
            shortable: instruments.shortable,
          })
          .from(instruments)
          .where(inArray(instruments.id, [...ids]));
  return {
    inputs: row.inputs as BacktestInputs,
    definition: definition,
    ...(machine ? { machine } : {}),
    ...(volTarget ? { volTarget } : {}),
    instruments: new Map(rows.map((r) => [r.id, instrumentRef(r)])),
    cancelRequested: row.cancelRequested,
    attempts: row.attempts,
    pinnedRunner: row.pinnedRunner,
  };
}

/**
 * Extends this worker's lease. Returns whether a cancel was requested, or null
 * if the lease is gone (another worker took over or the run ended).
 */
export async function renewLease(
  tx: Transaction,
  runId: string,
  worker: string,
  leaseSeconds: number,
): Promise<{ cancelRequested: boolean } | null> {
  const [row] = await tx
    .update(backtestRuns)
    .set({ leaseExpiresAt: sql`now() + make_interval(secs => ${leaseSeconds})` })
    .where(ownedBy(runId, worker))
    .returning({ cancelRequested: backtestRuns.cancelRequested });
  return row ?? null;
}

/** N812: who runs a back test: the runner's name and the code commit it runs. */
export interface BacktestRunner {
  /** RUNNER_NAME, such as "Railway staging worker" or "Mac Studio" (at most 100 characters). */
  name: string;
  /** The git commit the runner's code was built from; null when it isn't known. */
  commit: string | null;
  /**
   * N820: the commit of the companion that claimed and ran it, when that is not the engine's
   * (`commit`); only the Mac Studio sends it. Absent, null or the same as `commit`: recorded as
   * null, so runner_commit is set only when the two differ.
   */
  runnerCommit?: string | null;
}

/**
 * N812: records which runner holds the run and the commit it runs, at each claim. A retry on
 * another runner overwrites it, so a finished run names the runner that finished it. Kept when
 * the run finishes (the lease owner is cleared then). Returns false if the lease is gone.
 */
export async function recordRunner(
  tx: Transaction,
  runId: string,
  worker: string,
  runner: BacktestRunner,
): Promise<boolean> {
  const rows = await tx
    .update(backtestRuns)
    .set({
      ranOn: runner.name.slice(0, 100),
      ranCommit: runner.commit?.slice(0, 64) ?? null,
      runnerCommit:
        runner.runnerCommit && runner.runnerCommit !== runner.commit
          ? runner.runnerCommit.slice(0, 64)
          : null,
    })
    .where(ownedBy(runId, worker))
    .returning({ id: backtestRuns.id });
  return rows.length > 0;
}

/**
 * N775 (spec Dec 18 Q4): the running attempt's heartbeat. Extends the lease and
 * keeps the progress the worker reported. Returns whether a cancel was asked,
 * or null if the lease is gone (another worker took over or the run ended).
 */
export async function heartbeatRun(
  tx: Transaction,
  runId: string,
  worker: string,
  leaseSeconds: number,
  progress: Omit<BacktestProgress, 'at'>,
): Promise<{ cancelRequested: boolean } | null> {
  const [row] = await tx
    .update(backtestRuns)
    .set({
      leaseExpiresAt: sql`now() + make_interval(secs => ${leaseSeconds})`,
      progress: sql`jsonb_strip_nulls(jsonb_build_object('stage', ${progress.stage}::text, 'done', ${progress.done}::int, 'total', ${progress.total}::int, 'symbols', ${progress.symbols ? JSON.stringify(progress.symbols) : null}::jsonb, 'at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))`,
    })
    .where(ownedBy(runId, worker))
    .returning({ cancelRequested: backtestRuns.cancelRequested });
  return row ?? null;
}

/**
 * Stores the result, and its trades in the Research Store when `research` is
 * given (ADR 0115). Returns the run's final status, or null if the lease was lost.
 */
export async function completeRun(
  tx: Transaction,
  userId: string,
  runId: string,
  worker: string,
  result: BacktestResult,
  research?: ResearchTx,
): Promise<BacktestRunStatus | null> {
  const { trades, metrics, timeline, trace, groupTrace, ...kept } = result;
  const traced = trace ?? groupTrace;
  // A rules or state-machine run's timeline goes to its own pages (N452), and a traced run's
  // trace to its own (N997); the result keeps how many rows there are.
  const rest = {
    ...kept,
    ...(timeline ? { timelineRows: timeline.length } : {}),
    ...(traced ? { traceRows: traced.length } : {}),
    ...(groupTrace ? { traceKind: 'group' as const } : {}),
  };
  const [row] = await tx
    .update(backtestRuns)
    .set({
      status: 'completed',
      engineVersion: result.engineVersion,
      dataVersions: result.dataVersions,
      // N788 (spec Dec 18 P2-9): the source the run's data versions name, one key per run.
      dataSource: provenanceKey(result.dataVersions, new Date()),
      // N766: the outcome rides with the headline metrics, so run lists have it.
      summary: { ...metrics, outcome: runOutcome(result) } satisfies StoredSummary,
      result: rest,
      // N883: the worker sets it against the market next, wherever it ran.
      vsMarketDue: sql`now()`,
      finishedAt: sql`now()`,
      leaseOwner: null,
      leaseExpiresAt: null,
    })
    .where(and(ownedBy(runId, worker), eq(backtestRuns.cancelRequested, false)))
    .returning({ id: backtestRuns.id });
  if (!row) return finishCanceled(tx, runId, worker);
  const store = async (t: Transaction) => {
    await storeTrades(t, userId, runId, trades);
    await storeTimeline(t, userId, runId, timeline ?? []);
    await storeTrace(t, userId, runId, traced ?? []);
  };
  // Research write before the run commits: if it fails the run isn't marked
  // completed; a retry replaces any trades a half-finished attempt left.
  if (research) await research(store);
  else await store(tx);
  return 'completed';
}

/** Replaces a run's stored trades (ADR 0115: they live in the Research Store). */
async function storeTrades(
  tx: Transaction,
  userId: string,
  runId: string,
  trades: BacktestResult['trades'],
): Promise<void> {
  await tx.delete(backtestTrades).where(eq(backtestTrades.runId, runId));
  // In batches (S00039 review 6a, 2026-12-05): one INSERT of 16,418 rows
  // overflowed the query builder's stack, and Postgres takes at most 65,535
  // parameters a statement (17 a row). 1,000 rows is 17,000 parameters.
  for (let i = 0; i < trades.length; i += TRADE_INSERT_BATCH) {
    await tx.insert(backtestTrades).values(
      trades.slice(i, i + TRADE_INSERT_BATCH).map((t) => ({
        userId,
        runId,
        cycle: t.cycle,
        status: t.status,
        entryTime: t.entryTime ? new Date(t.entryTime) : null,
        exitTime: t.exitTime ? new Date(t.exitTime) : null,
        grossPnl: t.grossPnl,
        costs: t.costs,
        netPnl: t.netPnl,
        returnPct: t.returnPct,
        legs: t.legs,
        exitReason: t.exitReason ?? null,
        direction: t.direction ?? null,
        entryGroup: t.group ?? null,
        sizing: t.sizing ?? null,
        atrStop: t.atrStop ?? null,
        expectedMove: t.expectedMove ?? null,
      })),
    );
  }
}

/** Trade rows per INSERT when a run's trades are saved. */
export const TRADE_INSERT_BATCH = 1000;

/** Replaces a run's stored position timeline pages (ADR 0133, N452; Research Store). */
async function storeTimeline(
  tx: Transaction,
  userId: string,
  runId: string,
  rows: PositionTimelineRow[],
): Promise<void> {
  await tx.delete(backtestPositionPages).where(eq(backtestPositionPages.runId, runId));
  const pages: { userId: string; runId: string; page: number; rows: PositionTimelineRow[] }[] = [];
  for (let i = 0; i * TIMELINE_PAGE_ROWS < rows.length; i++)
    pages.push({
      userId,
      runId,
      page: i,
      rows: rows.slice(i * TIMELINE_PAGE_ROWS, (i + 1) * TIMELINE_PAGE_ROWS),
    });
  // A few hundred pages per insert keeps each statement small.
  for (let i = 0; i < pages.length; i += 200)
    await tx.insert(backtestPositionPages).values(pages.slice(i, i + 200));
}

/** A page's rows: a single asset's sessions (N997) or a group's (N998). */
type TraceRows = SessionTraceRow[] | GroupTraceRow[];

/** Replaces a run's stored trace pages (N997, ADR 0258; Research Store). */
async function storeTrace(
  tx: Transaction,
  userId: string,
  runId: string,
  rows: TraceRows,
): Promise<void> {
  await tx.delete(backtestTracePages).where(eq(backtestTracePages.runId, runId));
  const pages: { userId: string; runId: string; page: number; rows: TraceRows }[] = [];
  for (let i = 0; i * TRACE_PAGE_ROWS < rows.length; i++)
    pages.push({
      userId,
      runId,
      page: i,
      rows: rows.slice(i * TRACE_PAGE_ROWS, (i + 1) * TRACE_PAGE_ROWS),
    });
  // Pages of 250 rows are large; a few at a time keeps each statement small.
  for (let i = 0; i < pages.length; i += 10)
    await tx.insert(backtestTracePages).values(pages.slice(i, i + 10));
}

/**
 * One page of a traced run's session-by-session record (N997): rows oldest first, and the
 * number of pages. Prices: the run's owner reads it in the app, never an agent tool (N964).
 */
export async function listBacktestTrace(
  tx: Transaction,
  runId: string,
  page: number,
  research?: ResearchTx,
): Promise<{ page: number; pages: number; rows: TraceRows }> {
  await getRunStatus(tx, runId);
  const read = async (t: Transaction) => {
    const [found] = await t
      .select({ rows: backtestTracePages.rows })
      .from(backtestTracePages)
      .where(and(eq(backtestTracePages.runId, runId), eq(backtestTracePages.page, page)));
    const [counted] = await t
      .select({ n: sql<number>`count(*)::int` })
      .from(backtestTracePages)
      .where(eq(backtestTracePages.runId, runId));
    return { page, pages: counted?.n ?? 0, rows: (found?.rows ?? []) as TraceRows };
  };
  return research ? research(read) : read(tx);
}

/**
 * One page of a run's position timeline (N452): rows in fill order, and the
 * number of pages. A process run's timeline is on its result instead.
 */
export async function listBacktestPositions(
  tx: Transaction,
  runId: string,
  page: number,
  research?: ResearchTx,
): Promise<{ page: number; pages: number; rows: PositionTimelineRow[] }> {
  await getRunStatus(tx, runId);
  const read = async (t: Transaction) => {
    const [found] = await t
      .select({ rows: backtestPositionPages.rows })
      .from(backtestPositionPages)
      .where(and(eq(backtestPositionPages.runId, runId), eq(backtestPositionPages.page, page)));
    const [counted] = await t
      .select({ n: sql<number>`count(*)::int` })
      .from(backtestPositionPages)
      .where(eq(backtestPositionPages.runId, runId));
    return { page, pages: counted?.n ?? 0, rows: (found?.rows ?? []) as PositionTimelineRow[] };
  };
  return research ? research(read) : read(tx);
}

/** Ends a run this worker holds as canceled, if a cancel was requested. */
export async function finishCanceled(
  tx: Transaction,
  runId: string,
  worker: string,
): Promise<BacktestRunStatus | null> {
  const [row] = await tx
    .update(backtestRuns)
    .set({ status: 'canceled', finishedAt: sql`now()`, leaseOwner: null, leaseExpiresAt: null })
    .where(and(ownedBy(runId, worker), eq(backtestRuns.cancelRequested, true)))
    .returning({ id: backtestRuns.id });
  return row ? 'canceled' : null;
}

/** Ends a run this worker holds as failed, with a message safe to show the user. */
export async function failRun(
  tx: Transaction,
  runId: string,
  worker: string,
  message: string,
): Promise<boolean> {
  const rows = await tx
    .update(backtestRuns)
    .set({
      status: 'failed',
      error: message.slice(0, 500),
      finishedAt: sql`now()`,
      leaseOwner: null,
      leaseExpiresAt: null,
    })
    .where(ownedBy(runId, worker))
    .returning({ id: backtestRuns.id });
  return rows.length > 0;
}

const instrumentRef = (r: {
  symbol: string;
  assetClass: string;
  lotSize: string;
  shortable: boolean | null;
}): InstrumentRef => ({
  symbol: r.symbol,
  assetClass: r.assetClass,
  lotSize: r.lotSize,
  ...(r.shortable !== null ? { shortable: r.shortable } : {}),
});

/** Symbol, asset class and lot size of instruments, e.g. a resolved universe's members. */
export async function instrumentRefs(
  tx: Transaction,
  ids: readonly string[],
): Promise<Map<string, InstrumentRef>> {
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({
      id: instruments.id,
      symbol: instruments.symbol,
      assetClass: instruments.assetClass,
      lotSize: instruments.lotSize,
      shortable: instruments.shortable,
    })
    .from(instruments)
    .where(inArray(instruments.id, [...ids]));
  return new Map(rows.map((r) => [r.id, instrumentRef(r)]));
}
