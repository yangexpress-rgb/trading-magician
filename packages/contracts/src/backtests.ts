import {
  backtestInputsSchema,
  DEFAULT_BACKTEST_INPUTS,
  BACKTEST_LOOKBACKS,
  MASS_TEST_MAX_RUNS,
  MASS_TEST_MIN_RUNS,
  type BacktestInputs,
  type BacktestLookback,
  type BacktestMetrics,
  type BacktestResult,
  type BacktestTradeLeg,
  type PositionTimelineRow,
  type GroupTraceRow,
  type SessionTraceRow,
  type RunOutcome,
  type RunFailure,
  type Provenance,
  type StoredMarketComparison,
  type WhatIfScore,
} from '@tm/backtest';
import { z } from 'zod';

/**
 * Request and response shapes for back tests (Design v1.0 §7, §14.2). Inputs
 * left out of a request take the proposed defaults (§20 #5, #6).
 */

export const startBacktestRequest = z.preprocess((v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  // N783 (spec Dec 18 P1-4): a capital sent is this run's own override and is never saved to
  // the strategy. Without one the server picks it (strategy, allocation, account, $10,000);
  // the placeholder below is replaced there. A source sent by the caller is ignored.
  const { initialCapital, capitalSource: _sent, ...rest } = v as Record<string, unknown>;
  void _sent;
  return initialCapital === undefined || initialCapital === null || initialCapital === ''
    ? { ...DEFAULT_BACKTEST_INPUTS, ...rest }
    : {
        ...DEFAULT_BACKTEST_INPUTS,
        ...rest,
        initialCapital:
          typeof initialCapital === 'string'
            ? initialCapital.trim().replace(/,/g, '')
            : initialCapital,
        capitalSource: 'override',
      };
}, backtestInputsSchema);
export type StartBacktestRequest = Partial<Omit<BacktestInputs, 'capitalSource'>> &
  Pick<BacktestInputs, 'from' | 'to'>;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

/**
 * N995 (ADR 0257): a Mass Test: the inputs of one run, less its dates, plus the set's end day,
 * how many runs and each run's length. The server works out the back-to-back periods.
 */
export const startMassTestRequest = z.preprocess(
  (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    const {
      ends,
      runs,
      each,
      from: _f,
      to: _t,
      lookback: _l,
      ...rest
    } = v as Record<string, unknown>;
    void _f;
    void _t;
    void _l;
    return { ends, runs, each, inputs: rest };
  },
  z.object({
    ends: day,
    runs: z.coerce
      .number()
      .int()
      .min(MASS_TEST_MIN_RUNS, `At least ${MASS_TEST_MIN_RUNS} runs`)
      .max(MASS_TEST_MAX_RUNS, `At most ${MASS_TEST_MAX_RUNS} runs`),
    each: z.enum(BACKTEST_LOOKBACKS),
    inputs: z.record(z.string(), z.unknown()),
  }),
);
export type StartMassTestRequest = Partial<
  Omit<BacktestInputs, 'capitalSource' | 'from' | 'to' | 'lookback'>
> & { ends: string; runs: number; each: BacktestLookback };

/** N995: the runs a Mass Test queued, latest period first. */
export interface MassTestDto {
  id: string;
  runs: BacktestRunDto[];
}

export const BACKTEST_RUN_STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
  'canceled',
] as const;
export type BacktestRunStatusDto = (typeof BACKTEST_RUN_STATUSES)[number];

export interface BacktestRunSummaryDto {
  id: string;
  strategyId: string;
  versionId: string;
  versionNo: number;
  definitionHash: string;
  status: BacktestRunStatusDto;
  inputs: BacktestInputs;
  dataSource: string;
  engineVersion: string | null;
  /** N775: left out of lists unless asked (includeDataVersions); dataVersionCount always. */
  dataVersions?: string[];
  dataVersionCount: number;
  metrics: BacktestMetrics | null;
  error: string | null;
  cancelRequested: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** N634: 'iex' for runs created before the SIP switch (2026-12-05 14:46:17 UTC). */
  dataEra: 'iex' | 'sip';
  /** N766: whether a completed run traded, or why not; null until it completes. */
  outcome: RunOutcome | null;
  /** N775: a queued run's place in the queue (1 = next); null once it isn't queued. */
  queuePosition: number | null;
  /** N775: a running run's last heartbeat: stage and bars done out of the total. */
  progress: {
    /** N949: `waiting_update` while a Studio run waits for its store's update to end. */
    stage: 'loading' | 'simulating' | 'saving' | 'waiting_update';
    done: number;
    total: number;
    /** With `waiting_update`: the symbols the run waits for. */
    symbols?: string[] | undefined;
    at: string;
  } | null;
  /** N812: the runner that ran it (such as "Mac Studio") and its code commit; null if not recorded. */
  ranOn: string | null;
  ranCommit: string | null;
  /**
   * N820: a Studio run's companion commit, when the companion that ran it is not the engine's
   * checkout; ranCommit stays the engine's, which parity compares. Null on Railway.
   */
  runnerCommit: string | null;
  /** N817: the "Back tests run on" setting the run was claimed under; null while queued. */
  claimedUnder: 'railway' | 'studio' | null;
  /** N817 (ADR 0223): a Studio run's market-store version and data-through day; else null. */
  storeVersion: string | null;
  dataThrough: string | null;
  /**
   * N836: what the Mac Studio's store read for this run before it started, with the days, such as
   * "daily bars for 2026-12-24 (KO)"; null when it held everything.
   */
  storeFetched: string | null;
  /**
   * N817: why a queued run waits while back tests run on the Mac Studio: `studio` (waiting for
   * it) or `studio_offline` (it has not been in contact for 35 minutes); null when Railway's
   * worker will take it, as it does a run that reads data the Studio does not serve (N836).
   */
  waitingFor: 'studio' | 'studio_offline' | null;
  /**
   * N836: a correction to what the run recorded, or (N851) why a run the Mac Studio had taken went
   * to Railway; shown beside it, null for nearly every run.
   */
  runNote: string | null;
  /**
   * N883 (ADR 0224): the run against the market; null while it is not computed (just finished, or
   * from before N883). A list leaves out the chart's line.
   */
  vsMarket: StoredMarketComparison | null;
  /** N785: a failed run's cause (stopped responding, data or engine) and whether it was retried. */
  failure: RunFailure | null;
  /** N788: where the run's data came from: vendor, feed, adjustment and dates, as one label. */
  provenance: Provenance;
  /** N802: the later run with the same rules and inputs, whose figures stand; null for that one. */
  supersededBy: { id: string; createdAt: string } | null;
  /** N995 (ADR 0257): the run's place in its Mass Test set (1 = latest period); null for a single run. */
  massTest: { id: string; run: number; runs: number; each: BacktestLookback } | null;
}

export interface BacktestRunDto extends BacktestRunSummaryDto {
  /** A single run always has its data versions (N775 leaves them out of lists only). */
  dataVersions: string[];
  result: Omit<BacktestResult, 'trades' | 'metrics'> | null;
}

/** Risk-based sizing of one trade (v1.2 item 9). Money and prices are decimal strings. */
export interface BacktestTradeSizingDto {
  method: 'risk_atr';
  equity: string;
  /** The amount at risk: a % of equity, or dollars (ADR 0049). */
  riskPct?: string;
  riskAmount?: string;
  atrPeriod: number;
  atr: string;
  atrMultiple: string;
  stopDistance: string;
  /** Quantity the risk budget allows before account limits. */
  riskQuantity: string;
  quantity: string;
  /** The account limit that lowered the quantity, if any. */
  cappedBy?: string;
}

export interface BacktestTradeDto {
  cycle: number;
  status: 'closed' | 'open' | 'aborted';
  entryTime: string | null;
  exitTime: string | null;
  grossPnl: string;
  costs: string;
  netPnl: string;
  returnPct: string | null;
  legs: BacktestTradeLeg[];
  /** Why the cycle exited (v1.2); absent on older runs. */
  exitReason?:
    | 'condition'
    | 'rebalance'
    | 'time_stop'
    | 'atr_stop'
    | 'expected_move'
    | 'trailing_stop'
    | 'session_end'
    | 'strategy_trailing_stop'
    | 'bars_stopped';
  /** Two-sided strategies (v1.2 item 8): long or short, and the entry group's name. */
  direction?: 'long' | 'short';
  group?: string;
  /** Risk-based sizing (v1.2 item 9): how the Entry quantity was worked out. */
  sizing?: BacktestTradeSizingDto;
  /** ATR stop (v1.2 item 9): ATR at entry, the entry price and the fixed stop level. */
  atrStop?: {
    atr: string;
    atrMultiple: string;
    direction: 'long' | 'short';
    entryPrice: string;
    level: string;
  };
  /** Expected-move exit (ADR 0053): the move captured at entry and the fixed band. */
  expectedMove?: {
    movePct: string;
    horizon: 1 | 5;
    multiple: string;
    side: 'either' | 'gain' | 'loss';
    direction: 'long' | 'short';
    entryPrice: string;
    lower: string;
    upper: string;
  };
}

export interface BacktestListDto {
  runs: BacktestRunSummaryDto[];
}

export interface BacktestTradesDto {
  trades: BacktestTradeDto[];
}

/** One page of a rules or state-machine run's position timeline (ADR 0133, N452). */
export interface BacktestPositionsDto {
  page: number;
  pages: number;
  rows: PositionTimelineRow[];
}

/** One page of a traced run's session rows (N997, ADR 0258): the run's owner, in the app only. */
export interface BacktestTraceDto {
  page: number;
  pages: number;
  /** A single asset's sessions, or a group run's (`traceKind` 'group', N998). */
  rows: SessionTraceRow[] | GroupTraceRow[];
}

/**
 * N1006 (ADR 0267, Strategy Tune 2a): "What if": this copy scored against the strategy it
 * states a change to (by default the one it was copied from). The change is in the owner's
 * words; both run over the "What if" window at this capital (default $100,000).
 */
export const startWhatIfRequest = z
  .object({
    baseStrategyId: z.uuid().optional(),
    change: z.string().trim().min(1, 'Say what the copy changes').max(2000),
    initialCapital: z
      .string()
      .trim()
      .regex(/^\d+(\.\d{1,2})?$/, 'Use a whole amount, such as 100000')
      .optional(),
  })
  .strict();
export type StartWhatIfRequest = z.infer<typeof startWhatIfRequest>;

/**
 * N1006: a try or look made outside the app, entered in the ledger by hand. `try` is a declared
 * change scored to be kept or dropped (counted); `diagnosis` changed nothing (seen years only).
 */
export const recordTryRequest = z
  .object({
    purpose: z.enum(['try', 'diagnosis']),
    change: z.string().trim().min(1, 'Say what was tried or looked at').max(2000),
    years: z.array(z.number().int().min(2000).max(2100)).min(1).max(40),
    outcome: z.string().trim().max(500).optional(),
  })
  .strict();
export type RecordTryRequest = z.infer<typeof recordTryRequest>;

/** N1006: one try in the ledger, as the strategy page reads it. */
export interface StrategyTryDto {
  id: string;
  kind: 'what_if' | 'study';
  purpose: 'try' | 'diagnosis';
  counted: boolean;
  change: string;
  status: 'running' | 'scored' | 'failed' | 'recorded';
  years: number[] | null;
  outcome: string | null;
  baseStrategyId: string;
  baseNumber: string | null;
  baseName: string | null;
  candidateStrategyId: string | null;
  candidateNumber: string | null;
  candidateName: string | null;
  baseRunId: string | null;
  candidateRunId: string | null;
  score: WhatIfScore | null;
  failure: string | null;
  createdAt: string;
  scoredAt: string | null;
}

/** N1006: a strategy's tries ledger, the years its back tests read, and its source. */
export interface TriesLedgerDto {
  tries: StrategyTryDto[];
  count: number;
  looks: number;
  seenYears: number[];
  copiedFrom: { id: string; number: string | null; name: string } | null;
}
