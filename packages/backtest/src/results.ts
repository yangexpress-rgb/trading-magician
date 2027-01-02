import type { BracketRunReport } from './bracket/backtest';
import type { DataQuality } from './provenance';
import type { SessionTraceRow } from './trace';
import type { TraceRemoval } from './trace-diagnosis';
import type { GroupTraceRow, TraceFeatureDay, TraceFeatures, TraceTrade } from './trace-group';
import type {
  MembershipSource,
  RiskSizing,
  ConditionNode,
  OrderSide,
  OrderType,
  Phase,
  PhaseName,
  PlannedOrder,
} from '@tm/domain';

/** Bumped whenever simulation semantics change, so old results stay explainable (§7.2). */
export const ENGINE_VERSION = 'engine@1';

export const SHARPE_METHOD =
  'Mean daily return divided by the standard deviation of daily returns, times √252, with a zero risk-free rate. Needs at least 20 trading days.';

export interface BacktestFill {
  time: string;
  cycle: number;
  legId: string;
  legLabel: string;
  phase: PhaseName | 'flatten';
  instrumentId: string;
  symbol: string;
  side: OrderSide;
  quantity: string;
  price: string;
  commission: string;
  slippage: string;
}

export interface BacktestTradeLeg {
  legId: string;
  legLabel: string;
  phase: PhaseName | 'flatten';
  instrumentId: string;
  symbol: string;
  side: OrderSide;
  quantity: string;
  averagePrice: string | null;
}

export interface BacktestTrade {
  cycle: number;
  /** Closed: back to flat. Open: still holding when the test ended. Aborted: Entry never filled. */
  status: 'closed' | 'open' | 'aborted';
  entryTime: string | null;
  exitTime: string | null;
  legs: BacktestTradeLeg[];
  grossPnl: string;
  costs: string;
  netPnl: string;
  /** Net P/L as a percentage of the Entry value. */
  returnPct: string | null;
  /** N783: what the Entry legs cost (or took in), $; rules runs only. */
  entryValue?: string;
  /** Which rule closed the cycle, for strategies using v1.2 rules. */
  exitReason?:
    | 'condition'
    | 'rebalance'
    | 'time_stop'
    | 'atr_stop'
    | 'expected_move'
    | 'trailing_stop'
    | 'session_end'
    | 'strategy_trailing_stop'
    | 'option_target'
    | 'option_dte'
    | 'closed_before_expiry'
    | 'expired_worthless'
    | 'exercised'
    | 'bars_stopped';
  /** Two-sided strategies (v1.2 item 8): the direction and entry group of the trade. */
  direction?: 'long' | 'short';
  group?: string;
  /** Risk-based sizing (v1.2 item 9): equity, risk %, ATR at entry, stop distance, quantity. */
  sizing?: RiskSizing;
  /** ATR stop (v1.2 item 9): ATR at entry, average entry price and the fixed stop level. */
  atrStop?: {
    atr: string;
    atrMultiple: string;
    direction: 'long' | 'short';
    entryPrice: string;
    level: string;
  };
  /** Expected-move exit (ADR 0053): the move at entry and the fixed band. */
  expectedMove?: ExpectedMoveRecord;
}

export interface ExpectedMoveRecord {
  /** The expected move captured at entry, as a fraction of the price. */
  movePct: string;
  horizon: 1 | 5;
  multiple: string;
  side: 'either' | 'gain' | 'loss';
  direction: 'long' | 'short';
  entryPrice: string;
  lower: string;
  upper: string;
}

/**
 * One evaluation of a Selection group or of per-leg conditions (v1.2):
 * the table the engine ranked, so a rebalance can be checked by hand.
 * Rows are [symbol, metric value, pre-filter or leg condition, rank,
 * selected, why left out].
 */
export type SelectionRow = [
  string,
  string | null,
  boolean | null,
  number | null,
  boolean,
  string | null,
];

export interface SelectionRound {
  time: string;
  /** Scheduled period evaluated, e.g. "2025-03" for month end, or the day on a daily schedule. */
  period: string;
  /** The strategy-level Entry condition gating a Selection group; null when unknown. */
  gate?: boolean | null;
  rows: SelectionRow[];
  entered: string[];
  exited: string[];
  /**
   * N764 (O-042): picks that met Entry when but that the cash or the
   * strategy's exposure room couldn't take after the higher-ranked picks: met,
   * not funded, no cycle. Absent on older runs and rounds with none.
   */
  notFunded?: string[];
  /** Entries were held back by the daily loss limit or drawdown. */
  halted?: boolean;
}

export interface SelectionLog {
  kind: 'ranking' | 'legs';
  metric: { metric: string; params: Record<string, number | string> } | null;
  direction: 'asc' | 'desc';
  /** Check Entry in words (N227); a saved frequency code on older runs. */
  schedule: string;
  /** Older runs: when in the day, when after the open (N226). */
  scheduleAt?: string;
  exclusionLabels: Record<string, string>;
  rounds: SelectionRound[];
}

export interface EquityPoint {
  time: string;
  equity: string;
  cash: string;
  grossExposure: string;
  netExposure: string;
}

export interface InstrumentContribution {
  instrumentId: string;
  symbol: string;
  legs: string[];
  grossPnl: string;
  costs: string;
  netPnl: string;
  fills: number;
}

export interface BacktestWarning {
  code: string;
  message: string;
  count: number;
}

export interface BacktestMetrics {
  initialCapital: string;
  finalEquity: string;
  netReturnPct: string;
  grossReturnPct: string;
  maxDrawdownPct: string;
  /** Null when no cycle closed. */
  winRatePct: string | null;
  /** Null when there were no losing cycles (or no cycles). */
  profitFactor: string | null;
  sharpe: string | null;
  cycles: number;
  closedCycles: number;
  orders: number;
  fills: number;
  commission: string;
  slippage: string;
  borrow: string;
  averageExposurePct: string;
  /** N783 (spec Dec 18 P1-4): figures per closed trade; absent on runs made before it. */
  perTrade?: PerTradeMetrics;
  /**
   * ADR 0217: holdings the run closed at their last price because their bars stop, and the run's
   * result with those shares at zero instead. Only on runs that closed one.
   */
  stoppedBars?: StoppedBars;
}

/** A holding closed at its last price because its bars stop (ADR 0217). */
export interface StoppedPosition {
  symbol: string;
  /** The day of its last bar, and of the next one; null when none comes in the run. */
  lastDay: string;
  nextDay: string | null;
  /** Units closed (negative for a short), the price, and their product. */
  quantity: string;
  price: string;
  value: string;
}

/**
 * Whether the last price was right can't be read from the bars: a takeover pays about that, a
 * failed company nothing. So both results are kept. The second takes the closing value off the
 * first; every other trade is the same.
 */
export interface StoppedBars {
  positions: StoppedPosition[];
  finalEquityAtZero: string;
  netReturnPctAtZero: string;
}

/**
 * N783: closed trades judged one by one, so runs at different capital compare. Returns are
 * net P/L over the trade's own entry value, so they don't depend on the account's size.
 */
export interface PerTradeMetrics {
  /** Closed trades (cycles back to flat). */
  trades: number;
  /** Mean of each closed trade's net return on its entry value, %. Null with no trades. */
  averageReturnPct: string | null;
  /** Mean net P/L per closed trade, $. Null with no trades. */
  expectancy: string | null;
  /** Total net P/L over total entry value of the closed trades, %: the dollar-weighted return. */
  expectancyPct: string | null;
  /** Median calendar days from entry fill to exit fill. Null with no trades. */
  medianHoldDays: string | null;
}

/** Three-valued truth as stored: null means unknown (missing data). */
export type StoredTruth = boolean | null;

/** One node of a condition tree on one bar. Groups carry only their truth. */
export interface ConditionCheck {
  id: string;
  truth: StoredTruth;
  /** Comparisons only: the values that were compared, null when unavailable. */
  left?: string | null;
  right?: string | null;
  upper?: string | null;
  /** Crosses only: the values one bar earlier. */
  prevLeft?: string | null;
  prevRight?: string | null;
  /**
   * Options metrics only (options brief v2 §5.3): the as-of date of each
   * end-of-day signal read, with "(rebuilt)"
   * after a date whose signal came from the approximate history rebuild.
   */
  optionsAsOf?: string[];
  /** The earnings, deal and rate records read, e.g. "earnings 2026-10-30" (ADR 0058). */
  eventsAsOf?: string[];
  /**
   * `ml.score` reads only (ML brief v1 §10): each score's provenance, e.g.
   * "ML score 0.83 — model mf-ranker-ridge, run 14, trained through Aug 29,
   * 2026, score dated Sep 30, 2026".
   */
  mlAsOf?: string[];
  /** The values inside a calculated side, by expression id (N218). */
  inputs?: Record<string, string | null>;
  /**
   * Own standings only (N440): today's percentile among its previous known
   * values (0–1, ties counting half) and how many it was ranked among.
   * Null percentile: fewer than 120 earlier values.
   */
  standing?: { percentile: number | null; window: number };
  /**
   * Quintiles only (N441): the member's share of values below it that day,
   * how many members had a value, and where the top quintile starts and the
   * bottom one ends. Nulls: not worked out (no value, a thin day).
   */
  quintile?: {
    fraction: number | null;
    known: number | null;
    topFrom: number | null;
    bottomBelow: number | null;
  };
}

/**
 * Why a qualifying condition did or didn't act on a bar:
 * - fired: the trigger fired and orders were planned;
 * - confirming: true, but still inside the confirmation bars;
 * - cooldown: true, but inside the cooldown after the last firing;
 * - already_true: true on the previous bar too, and the trigger fires on the change only;
 * - fired_before: the trigger fires once per cycle and already did;
 * - cycle_open (Entry): fired, but a cycle was already open and re-entry is off or capped;
 * - daily_loss / drawdown / trailing_stop (Entry): fired, but new entries were halted.
 * - not_funded (Entry, Selection): met, but the cash or the strategy's exposure
 *   room ran out at this pick's rank (N764); no cycle, never a rejection.
 */
export type ConditionOutcome =
  | 'fired'
  | 'confirming'
  | 'cooldown'
  | 'already_true'
  | 'fired_before'
  | 'cycle_open'
  | 'daily_loss'
  | 'drawdown'
  | 'trailing_stop'
  | 'not_funded';

export interface ConditionBar {
  /** The close of the bar the conditions were checked on. */
  time: string;
  /**
   * Exit: the cycle whose position the Exit was watching. Entry: the cycle a
   * firing opened, added to or triggered (N166; absent on older runs).
   */
  cycle?: number;
  truth: StoredTruth;
  outcome?: ConditionOutcome;
  checks: ConditionCheck[];
  /**
   * Group strategies whose Entry reads "this stock" (N728): the member this row
   * checked. Absent on rows that check the strategy as a whole.
   */
  instrumentId?: string;
}

export interface ComparisonSummary {
  id: string;
  trueBars: number;
  falseBars: number;
  unknownBars: number;
  firstTrue: string | null;
  lastTrue: string | null;
}

export interface PhaseConditionReport {
  /** The rules that were tested, so the report reads without the strategy. */
  condition: ConditionNode;
  /** Absent for a slot's Exit, which has no trigger (ADR 0049). */
  trigger?: Phase['trigger'] | undefined;
  evaluated: number;
  trueBars: number;
  falseBars: number;
  unknownBars: number;
  fired: number;
  /**
   * N728: set when Entry was checked once for each selected member of a group
   * on each day. `evaluated`, the true/false/no-data counts and the comparison
   * counts then count member checks (stock-days), `fired` counts members
   * entered, and only member checks that were true are kept in `bars`.
   */
  perMember?: { days: number; firedDays: number };
  comparisons: ComparisonSummary[];
  /** Bar-by-bar checks, oldest first; see `barsTruncated`. */
  bars: ConditionBar[];
  /** Set when there were too many bars to keep: only bars that were true, fired or changed are kept. */
  barsTruncated: boolean;
}

export type OrderOutcome =
  'filled' | 'partial' | 'canceled' | 'rejected' | 'skipped' | 'working_at_end' | 'not_sent';

/** One planned order (leg) of one cycle: what was tried, and what came of it. */
export interface BacktestOrder {
  cycle: number;
  phase: PhaseName | 'flatten';
  legId: string;
  legLabel: string;
  instrumentId: string;
  symbol: string;
  side: OrderSide;
  orderType: OrderType;
  timeInForce: PlannedOrder['timeInForce'];
  outcome: OrderOutcome;
  /** Why it ended this way, as a code the UI words; null for a plain full fill. */
  reason: string | null;
  /** Figures behind the reason, e.g. the collar limit and how far the price moved. */
  detail: Record<string, string>;
  /** When the leg was due and sized (a bar close), or null if it never was. */
  decidedAt: string | null;
  /** When it could first fill: the decision time, or the next open if the market was closed. */
  activeFrom: string | null;
  endedAt: string | null;
  quantity: string | null;
  limitPrice: string | null;
  stopPrice: string | null;
  /** The last close when it was decided (the collar anchor is in `detail` when it canceled, N325). */
  referencePrice: string | null;
  filledQuantity: string;
  averagePrice: string | null;
  fills: number;
  /** Bars it was working on before it ended. */
  barsWorking: number;
  /** The best price the market offered while it worked (lowest for a buy, highest for a sell). */
  bestPrice: string | null;
  /**
   * N458: how the quantity was settled at the fill price. Present for a
   * dollar-amount leg, and for any opening order cut at the fill to stay
   * within Maximum order size or Maximum strategy exposure.
   */
  sizedAtFill?: FillSizing;
}

/** N458: a quantity decided at the signal's close and settled at the fill price. */
export interface FillSizing {
  /** The leg's dollar amount, for a dollar-amount leg. */
  amount?: string;
  /** The close it was decided on, and the quantity that gave. */
  decisionPrice: string;
  decisionQuantity: string;
  /** The first fill's price (after slippage), and the quantity at it. */
  fillPrice: string;
  quantity: string;
  /** The limit that cut it at the fill, if one did. */
  cappedBy?: 'max_order_size' | 'max_exposure' | 'buying_power';
  capLimit?: string;
}

/** One instrument's share of one cycle's P/L (N166): marked to the last close while still open. */
export interface CycleInstrumentPnl {
  instrumentId: string;
  symbol: string;
  grossPnl: string;
  costs: string;
  netPnl: string;
  /**
   * A cycle still open when the test ended (N460): what it held and the last
   * close it was valued at. Absent on closed cycles and on older runs.
   */
  end?: EndValuation;
}

/** One holding valued at the end of the test, at its last close (N460). */
export interface EndValuation {
  /** Signed: negative for a short. */
  quantity: string;
  /** The last close, per share or contract; null when the instrument had none. */
  mark: string | null;
  /** When that close's bar ended. */
  markTime: string | null;
  /** quantity × mark (× multiplier), as the final equity counts it. */
  value: string;
}

/**
 * The book when the test ended (N460): every holding valued at its last close,
 * the final equity point's figures, dated the last test day. Shown as the
 * Positions table's last row; not one of the timeline rows, which stay one
 * per fill.
 */
export interface EndBook {
  /** The last test day. */
  on: string;
  /** The final equity point's time. */
  time: string;
  after: ProcessTimelineRow['after'];
}

/** The trailing stop as it stood when a cycle ended or the test did (N166, ADR 0059). */
export interface TrailingStopRecord {
  percent: string;
  direction: 'long' | 'short';
  entryPrice: string;
  /** The best daily close since entry (from the entry price) before the last check. */
  peak: string;
  /** The stop level the last daily close was compared with. */
  level: string;
  /** The last daily close checked, and when. */
  close: string;
  time: string;
  /** Daily closes checked while the position was open. */
  checks: number;
  hit: boolean;
}

/**
 * Why a group picked this cycle's stock (N219): the Check Entry it was picked
 * at, the filter and Enter when as they read for this stock, and its ranking.
 */
export interface CyclePick {
  time: string;
  instrumentId: string;
  symbol: string;
  /** Members of the group checked at this Check Entry. */
  members: number;
  /** Members that passed the filter (all of them without one). */
  passed: number;
  /** Members ranked: passed the filter and had a ranking value. */
  ranked: number;
  /** How many picks the group keeps. */
  count: number;
  rank: number | null;
  /** The ranking metric's value for this stock; null without a ranking. */
  value: string | null;
  /** Ranked by `ml.score`: the score's provenance line (ML brief v1 §10). */
  ml?: string;
  filter?: { truth: StoredTruth; checks: ConditionCheck[] };
  /** Enter when for this stock, when it reads "this stock" (ADR 0073). */
  enterWhen?: { truth: StoredTruth; checks: ConditionCheck[] };
}

/** What the cycle card needs beyond the trade row (N166), stored with the run's result. */
export interface CycleDetail {
  cycle: number;
  instruments: CycleInstrumentPnl[];
  trailingStop?: TrailingStopRecord;
  pick?: CyclePick;
}

/**
 * The run's strategy in its three parts (N220, ADR 0073), so the cycle card
 * reads without the version: what it traded, and when Entry and Exit were checked.
 */
export interface RunPlan {
  trade:
    | { kind: 'assets'; symbols: string[] }
    | {
        kind: 'group';
        universe: { type: 'builtin'; id: string } | { type: 'list'; size: number };
        filter?: ConditionNode;
        ranking?: {
          metric: string;
          params: Record<string, number | string>;
          direction: 'asc' | 'desc';
          count: { type: 'fixed' | 'percent'; value: number };
        };
      };
  /**
   * Check Entry in words (N227), e.g. "1st 5-minute bar, every trading day".
   * Runs before N227 stored the saved frequency code ("monthEnd"), with
   * `entryScheduleAt` for a check after the open.
   */
  entrySchedule: string;
  /** Null: Exit was checked on every bar the run stepped on. */
  exitSchedule: string | null;
  entryScheduleAt?: string;
  exitScheduleAt?: string;
  /** Enter when reads "this stock", so it was checked for each candidate. */
  perCandidate: boolean;
}

export interface BacktestResult {
  engineVersion: string;
  dataVersions: string[];
  assumptions: string[];
  sharpeMethod: string;
  metrics: BacktestMetrics;
  equity: EquityPoint[];
  trades: BacktestTrade[];
  fills: BacktestFill[];
  contributions: InstrumentContribution[];
  warnings: BacktestWarning[];
  /** How the Entry and Exit conditions evaluated. Absent on runs from before it was recorded. */
  conditions?: { entry: PhaseConditionReport; exit: PhaseConditionReport };
  /** The other entry groups' conditions (v1.2 item 8); `conditions` holds the first group's. */
  groupConditions?: {
    id: string;
    label: string;
    direction: 'long' | 'short';
    entry: PhaseConditionReport;
    exit: PhaseConditionReport;
    /** The group's own Entry and Exit leg ids, to tell its orders apart. */
    legIds: string[];
  }[];
  /** Every planned order of every cycle, in the order it was due. Absent on older runs. */
  orders?: BacktestOrder[];
  /** Symbols by instrument id, for wording conditions. */
  symbols?: Record<string, string>;
  /** Selection group rankings or per-leg selections, evaluation by evaluation (v1.2). */
  selections?: SelectionLog;
  /** Per-cycle detail for the cycle card (N166). Absent on older runs. */
  cycles?: CycleDetail[];
  /** The strategy's three parts as the run read them (N220). Absent on older runs. */
  plan?: RunPlan;
  /** A group run's members and how many could be priced (O208). Absent on older and single-stock runs. */
  membership?: MembershipCoverage;
  /** State-machine runs only (ADR 0124 P2b): the transitions and time in each state. */
  machine?: MachineRunReport;
  /** Vol-target runs only (N994): each decision close that rebalanced or was skipped. */
  volTarget?: VolTargetRunReport;
  /** N788: what the run's data was missing (series dropped, gaps, stale days). Absent on older runs. */
  dataQuality?: DataQuality;
  /**
   * The book after each fill of a rules or state-machine run (ADR 0133, N452):
   * the engine's output only. The worker stores it in pages of
   * TIMELINE_PAGE_ROWS rows and keeps `timelineRows` on the result.
   */
  timeline?: PositionTimelineRow[];
  /** How many timeline rows the run stored (N452). Absent on older runs and process runs. */
  timelineRows?: number;
  /** The book at the end of the test when it still held something (N460). Absent on older runs. */
  endBook?: EndBook;
  /**
   * A traced run's session-by-session record (N997, ADR 0258, Strategy Tune 1a): the engine's
   * output only. Stored in pages of TRACE_PAGE_ROWS rows, read by the run's owner in the app
   * and never by an agent tool (N964); the result keeps `traceRows`.
   */
  trace?: SessionTraceRow[];
  /**
   * N998 (ADR 0259, Strategy Tune 1b): a traced Selection group run's record (Enter when per
   * member), stored in the same pages as `trace`; the result keeps `traceRows` and `traceKind`.
   */
  groupTrace?: GroupTraceRow[];
  /** How many trace rows the run stored (N997). Absent on runs that were not traced. */
  traceRows?: number;
  /** 'group' when the stored rows are GroupTraceRow (N998); absent for SessionTraceRow. */
  traceKind?: 'group';
  /** A group trace: which day's stored features its names are joined with (v3 §2). */
  traceFeatureDay?: TraceFeatureDay;
  /** A group trace run on the Studio: the features the companion joined by lab id (N998). */
  traceFeatures?: TraceFeatures;
  /** A group trace's trades for the diagnosis (slice 1c): percentages only, kept in the result. */
  traceTrades?: TraceTrade[];
  /** A group trace: the run again with each Entry comparison taken out, whole-run figures (slice 1c). */
  traceRemovals?: TraceRemoval[];
  /** Options process runs only (ADR 0132, N447): sales, share trades and moves. */
  process?: ProcessRunReport;
  /** Bracket execution runs only (N1005, ADR 0266): R, signals, entries and reconciliation. */
  bracket?: BracketRunReport;
}

/** One contract position a block's order opened in a process back test (N448). */
export interface ProcessSaleRow {
  blockId: string;
  /** "Block 1 (Sell put)". */
  block: string;
  legLabel: string;
  symbol: string;
  /** "SPY 600 put, Dec 19". */
  words: string;
  side: 'sold' | 'bought';
  contracts: number;
  openedOn: string;
  /** Per share. */
  openPrice: string;
  closedOn: string | null;
  closePrice: string | null;
  /** Null while still held. */
  outcome: 'expired' | 'assigned' | 'closedEarly' | 'rolled' | null;
  /** How it closed in words: "Assigned", "Profit target of 50% reached". */
  closeWhy?: string;
  /** Net cash it brought in (+) or cost (−), fees included; null while still held. */
  result: string | null;
}

/** Shares a process back test moved: an assignment, a call-away or an Asset block's order. */
export interface ProcessShareTradeRow {
  on: string;
  blockId: string | null;
  block: string | null;
  kind: 'assigned' | 'called_away' | 'asset_buy' | 'asset_sell';
  /** + bought, − sold. */
  shares: number;
  price: string;
  /** A sale's result against the shares' average cost, fees included; null for a purchase. */
  result: string | null;
}

/** One holding in a timeline snapshot (N451): a contract or the underlying's shares. */
export interface ProcessTimelineHolding {
  /** "SPY 600 put, Dec 19" or "SPY shares". */
  label: string;
  symbol: string;
  /** Signed: − sold contracts, + bought; or the share count. */
  qty: number;
  /** Per share: a contract's open price, or the shares' average cost. */
  cost: string;
  /**
   * Per share, at that day's close (a contract that has not traded yet: its
   * open price); null when the engine had no price for it, which values it at 0.
   */
  mark: string | null;
  /** Signed market value at the mark. */
  value: string;
  /**
   * Rules and state-machine runs (N460): the close of the row's own date, the
   * price the equity curve values that date at, and the value at it. The
   * Positions table shows these; `mark` stays the close the engine had when
   * the fill happened. Absent on older runs and process runs.
   */
  dayMark?: string | null;
  /** The date of `dayMark` when the row's date had no close in the run's data. */
  dayMarkOn?: string;
  dayValue?: string;
}

/**
 * One transaction of a process back test and the whole book right after it
 * (ADR 0133, N451): one row per recorded fill, in fill order, so
 * `timeline.length === fills.length`.
 */
export interface ProcessTimelineRow {
  /** 1-based, in fill order. */
  seq: number;
  /** The session date it took effect. */
  on: string;
  kind:
    | 'open'
    | 'close'
    | 'expired'
    | 'assigned'
    | 'called_away'
    | 'asset_buy'
    | 'asset_sell'
    /** A rules or state-machine run's fill (N452). */
    | 'fill';
  /**
   * Cash the book moved since the previous row without a fill: the rules
   * engine's borrow on short shares (N452). Absent when nothing moved.
   * after.cash = previous after.cash + carry + change.cashEffect.
   */
  carry?: string;
  /** For `close`: why it closed before expiry. */
  reason?: 'closedEarly' | 'rolled';
  block: string | null;
  /** Plain words: "Sold 1 SPY 600 put, Dec 19 at $5.51". */
  text: string;
  change: {
    label: string;
    symbol: string;
    /** Change to the signed quantity: selling to open a put is −1, buying it back +1. */
    qty: number;
    /** Per share. */
    price: string;
    /** Signed cash movement, fees included (slippage is in the price). */
    cashEffect: string;
  };
  after: {
    /** All the book's cash, premiums included. */
    cash: string;
    /** The part of `cash` held against open sold positions (short puts, sold sets). */
    reserved: string;
    /** cash − reserved. */
    free: string;
    holdings: ProcessTimelineHolding[];
    /** cash + holdings at their marks: the equity curve's figure. */
    equity: string;
    /** Gross exposure, as the equity curve measures it. */
    exposure: string;
    /** Cash + holdings at their `dayMark`s: the row's book on its date's close (N460). */
    dayEquity?: string;
    /** Gross exposure at the `dayMark`s (N460). */
    dayExposure?: string;
  };
}

/**
 * E1 (N703): what an options process back test read when it decided to open a
 * cycle, recorded as the engine used it. Absent on runs made before E1.
 */
export interface ProcessEntryReading {
  /** The cycle number its fills carry. */
  cycle: number;
  blockId: string;
  /** The session whose close decided it; the orders fill at the next open. */
  decidedOn: string;
  /** The underlying's close the pick and the sizing read. */
  underlyingClose: string;
  /** Sets (or contracts) ordered. */
  count: number;
  /** A sold set's reserve per set as sized at the decision, on its legs' closes; null otherwise. */
  reserveEach: string | null;
  legs: {
    legId: string;
    symbol: string;
    side: 'sold' | 'bought';
    /** Calendar days from the decision to expiry. */
    dte: number;
    /** Per share: the contract's last close on or before the decision. */
    close: string | null;
    /** The delta the delta rule picked it at; null when the leg's rule isn't delta or had no close. */
    delta: number | null;
  }[];
  /**
   * N720: the IV percentile reading the block's gate passed on, when the block
   * has one; absent on ungated entries and on runs made before it.
   */
  ivGate?: {
    percentile: number;
    /** The stored signal's date (the latest closed day, at most 5 trading days old). */
    asOf: string;
    /** "the range up to 30": the bounds as the run judged them. */
    range: string;
    /** The entry replaced a roll the same decision (N717). */
    rolled?: boolean;
  };
}

/**
 * E1 (N703): one daily exit check of an open cycle, on that session's closes,
 * as the engine read it. One per open cycle per session it is held at the close.
 */
export interface ProcessExitCheck {
  cycle: number;
  on: string;
  underlyingClose: string;
  /** Calendar days to the held contracts' expiry. */
  dte: number;
  /** A set that took a credit reads as sold. */
  side: 'buy' | 'sell';
  /** Per share: the net credit (sold) or debit (bought) at the fills. */
  openPrice: string;
  /** Per share: what closing every leg reads at today's closes; null while any leg has no close today. */
  priceNow: string | null;
  legs: { symbol: string; close: string | null }[];
  /**
   * The nearest short strike's distance from the underlying's close, % of the close,
   * signed: + out of the money, − in the money by that much. The smallest across a
   * cycle's checks is its closest approach. Null without a short leg.
   */
  shortDistancePct: string | null;
  /** What this check decided: an exit rule, the 2% rule, or nothing. */
  fired: 'optionTarget' | 'optionDte' | 'optionStop' | 'optionDelta' | 'proximity' | null;
  /**
   * N714: each sold leg's delta the delta exit read on today's close, only
   * when the block arms it: the app's own (D1), or null with why it is
   * missing (A2: that leg was not judged).
   */
  deltas?: { symbol: string; delta: string | null; source: 'app' | null; missing?: string }[];
}

/**
 * N705: the underlying's close a cycle's expiry-day close read (the sold set's
 * buy-back, a bought leg's settlement, an assignment's moneyness), recorded as used.
 */
export interface ProcessExpiryClose {
  cycle: number;
  on: string;
  underlyingClose: string;
}

/** A timeline row of any engine (ADR 0133). */
export type PositionTimelineRow = ProcessTimelineRow;
/** Rows in one stored timeline page, and in one page of the Positions section. */
export const TIMELINE_PAGE_ROWS = 50;

export interface ProcessRunReport {
  engineVersion: string;
  units: number;
  blocks: { id: string; name: string }[];
  sales: ProcessSaleRow[];
  shareTrades: ProcessShareTradeRow[];
  /** Every move, in the run view's words (N422). */
  moves: { on: string; unit: number; text: string }[];
  /** Decisions that left something undone, with their Why lines (C4). */
  decisions: { on: string; why: string[] }[];
  /** Set when every unit reached End. */
  endedReason: string | null;
  finalTracks: { unit: number; blockId: string; ended: boolean; lots: number }[];
  sharesHeld: number;
  contractsHeld: number;
  /** Orders that waited 5 trading days for their contract to trade and lapsed (v0.2 fix 2). */
  lapsedOrders: number;
  /** Figures that mean nothing without trade cycles, shown as not applicable. */
  notApplicable: string[];
  /** The book after each transaction (N451). Absent on older runs. */
  timeline?: ProcessTimelineRow[];
  /** E1 (N703): the values the engine decided on. Absent on runs made before E1. */
  readings?: {
    entries: ProcessEntryReading[];
    checks: ProcessExitCheck[];
    /** N705: absent on runs recorded before it. */
    expiries?: ProcessExpiryClose[];
  };
  /**
   * P2 (N566): what the blocks' IV percentile gate sat out, when any block has
   * one: decision days sat out unknown or below, the first day a percentile was
   * read, and the months from the run's start until then.
   */
  ivGate?: {
    unknownDays: number;
    /** Known readings outside the range, either side (named before the range, N716). */
    belowDays: number;
    /** Of those, readings over the upper bound (N716); absent on runs before the range. */
    aboveDays?: number;
    firstKnown: string | null;
    monthsUnknownAtStart: number;
    sitOuts: {
      on: string;
      blockId: string;
      unknown: boolean;
      percentile: number | null;
      /** Which side of the range a known reading fell (N716). */
      outside?: 'below' | 'above';
      /** The sit-out refused the replacement of a roll this decision (N717). */
      rolled?: boolean;
    }[];
  };
  /**
   * N805 (ADR 0219): when any block sets a minimum net credit, the mornings a
   * set (or a single sold option) netted less at its own fill prices and was
   * not opened, each with its net and the minimum, dollars a set.
   */
  minCredit?: {
    skips: {
      on: string;
      blockId: string;
      /** Net a set at the fill prices: credit positive, debit negative. */
      net: string;
      minCredit: string;
    }[];
  };
}

/**
 * How one transition went (state-machine brief v1.4 §2.4, §2.6):
 * - switched_no_orders: every leg was under 5% of equity, so the state changed with no orders;
 * - rebalancing: orders are out for the next open;
 * - done: every leg is under 0.5% of equity or too small for a whole lot;
 * - incomplete: not done yet, and completed on the next closes;
 * - stuck: not done within 5 trading days, and left as it was;
 * - superseded: a newer transition took over before it was done.
 */
export type MachineTransitionOutcome =
  'switched_no_orders' | 'rebalancing' | 'done' | 'incomplete' | 'stuck' | 'superseded';

export interface MachineTransitionRecord {
  /** 1-based, in order; the orders and fills of the transition carry it as their cycle. */
  index: number;
  /** `start`: the run's first day moves holdings to the replayed state (§2.9). */
  kind: 'switch' | 'start';
  /** The session date of the close that decided it. */
  on: string;
  fromStateId: string | null;
  toStateId: string;
  /** The row that decided it; null for the start. */
  rowId: string | null;
  /** The winning row's checks on that close (§2.6). */
  why: ConditionCheck[];
  outcome: MachineTransitionOutcome;
  /** Closes on which orders were planned toward the target. */
  attempts: number;
  orders: number;
  completedOn?: string;
  /** Timeline index of the last attempt; internal bookkeeping, kept for the record. */
  lastAttemptIndex?: number;
}

/** One stay in a state within the run, with the account's return over it (§2.6). */
export interface StateStay {
  stateId: string;
  /** The close it was entered on (or the run's first close). */
  from: string;
  /** The close that switched out of it, or the run's last close when ongoing. */
  to: string;
  sessions: number;
  /** Equity change from `from` to `to`, in %, null when either close has no value. */
  returnPct: string | null;
  ongoing: boolean;
}

/** One decision close of a vol-target run (N994): the blend it set and what it did. */
export interface VolTargetRebalanceRecord {
  index: number;
  /** `start`: the blend the run came into its first day with. */
  kind: 'start' | 'rebalance';
  /** The decision close (New York date); orders fill at the next open. */
  on: string;
  /** Realized volatility, % a year (4 places); null when it could not be read. */
  vol: string | null;
  leverage: string;
  basePct: string;
  leveragedPct: string;
  cashPct: string;
  /** orders: legs went out; on_target / within_band: nothing to trade; no_price: waited. */
  outcome: 'orders' | 'on_target' | 'within_band' | 'no_price';
  orders: number;
}

export interface VolTargetRunReport {
  engineVersion: string;
  cadence: 'weekly' | 'daily';
  rebalances: VolTargetRebalanceRecord[];
  /** The average target leverage over the run's days. */
  averageLeverage: string | null;
  /** Decision closes that placed orders. */
  traded: number;
  /** The reading at the run's last close, decision day or not: the "current" target leverage. */
  lastReading?: {
    on: string;
    vol: string | null;
    leverage: string | null;
    basePct: string | null;
    leveragedPct: string | null;
    cashPct: string | null;
  } | null;
  notApplicable: string[];
}

export interface MachineRunReport {
  engineVersion: string;
  /** The first loaded bar the state path was replayed from (§2.9). */
  replayedFrom: string | null;
  /** The state held coming into the run's first day. */
  startStateId: string;
  finalStateId: string;
  states: { id: string; name: string }[];
  transitions: MachineTransitionRecord[];
  stays: StateStay[];
  /** Figures that mean nothing without trade cycles (§2.6), shown as not applicable. */
  notApplicable: string[];
}

/**
 * Whose members a group run tested and how many it could price (O207, O208),
 * shown on the result's face so a priced subset is never silent.
 */
export interface MembershipCoverage {
  /** "S&P 500", or "the list" for a list of instruments. */
  label: string;
  /** The day the member data runs to; null for a list of instruments. */
  asOf: string | null;
  /** Whether the members followed the group day by day (N324) or are today's list. */
  pointInTime: boolean;
  /** Companies that were members on some day of the run (the picked ones when only some were). */
  members: number;
  /** Of those, the ones the run had price bars for. */
  priceable: number;
  /**
   * N1001 (ADR 0262), point-in-time groups: where the members came from (the imported file, its
   * SHA-256 and days, the hand-kept changes' last check and how many fall in the run's days),
   * and how many members had no instrument in the app. Absent on earlier runs.
   */
  source?: MembershipSource;
  unresolved?: number;
  /** The run read historical members only (N1001). */
  historicalOnly?: boolean;
}
