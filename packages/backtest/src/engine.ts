import {
  checkPreTradeRisk,
  groupStandingsView,
  stepStrategyTrail,
  type StrategyTrailState,
  atrExpr,
  atrStopHit,
  atrStopInstrument,
  atrStopLevel,
  atrStopOf,
  atrStopDistance,
  expectedMoveBand,
  expectedMoveExpr,
  expectedMoveHit,
  expectedMoveRuleOf,
  trailingPeak,
  trailingStopHit,
  trailingStopLevel,
  trailingStopRuleOf,
  exitFiresDirectly,
  newRuntimeTriggerState,
  planEntry,
  mlModelKey,
  mlProvenance,
  rankedLegs,
  rearmEntryTrigger,
  sizesFromAtr,
  type CycleState,
  type RuntimeTriggerState,
  riskSizingCap,
  stopCloseExpr,
  stopInterval,
  holdingExprs,
  holdingReads,
  tradingDaysHeld,
  stopCloseWord,
  type RiskSizing,
  entryGroups,
  isTwoSided,
  type GroupKey,
  evaluateCondition,
  hasComparisons,
  planSlots,
  rankUniverse,
  scheduledPeriod,
  scheduleOf,
  exitScheduleOf,
  readsThisInstrument,
  selectionOf,
  isCalendarSchedule,
  scheduleBarMinutes,
  scheduleLabel,
  selectLegs,
  slotDefinition,
  slotKey,
  slotModeOf,
  timeStopReached,
  withContext,
  EXCLUSION_LABELS,
  type Slot,
  evaluateExpr,
  nyDate,
  spanCovers,
  type MembershipSpan,
  nextTradingDay,
  regularSession,
  relativeDelaySeconds,
  sizeOrder,
  stepTrigger,
  SUBSTITUTED_FIELDS,
  type RiskCheckCode,
  type SizingSkip,
  type TriggerState,
  type OrderSide,
  type PhaseEvent,
  type PhaseName,
  type PlannedOrder,
  type SeriesResolver,
  type StrategyDefinition,
  withPositions,
  type Schedule,
  hasOptionLegs,
  isOptionLeg,
  optionFillPrice,
  effectivePrice,
  comboBuyingPower,
  comboMaxLoss,
  gcd,
  heldOptionsExposure,
  soldOptionRisk,
  optionRollDue,
  legSign,
  optionCombos,
  type HeldContract,
  bindCapital,
  isLongGap,
  pctNumber,
} from '@tm/domain';
import Decimal from 'decimal.js';
import {
  seriesExprs,
  seriesKey,
  watchOnlyInstruments,
  strategyInstruments,
  type InstrumentRef,
  type LoadedData,
} from './data';
import { simulateBracket } from './bracket/backtest';
import { realSeries } from './carried-bars';
import { quoteFill, stopReached, volumeCap, type Direction } from './fills';
import { ConditionRecorder, conditionChecks, whyNotFired } from './explain';
import {
  describeAssumptions,
  pinnedBracketInputs,
  usedAuctionOpens,
  type BacktestInputs,
  type BacktestInterval,
} from './inputs';
import { MarketView } from './market';
import {
  contractRef,
  heldOption,
  checkOptionFill,
  intrinsicValue,
  OPTION_FILL_ADJUSTED_CODE,
  optionFillAdjustedText,
  OPTIONS_BACKTEST_LABEL,
  OPTIONS_OPENING_VWAP_ASSUMPTION,
  type OptionFillProblem,
  optionExitOf,
  optionInstrumentId,
  pickContract,
  skipNoOpenInterestAssumptions,
  type OptionsBacktestData,
} from './options';
import { describeCoverage, optionsCoverage } from './options-coverage';
import { describeEarningsCoverage } from './events-coverage';
import { computeMetrics, stoppedBarsText } from './metrics';
import { SessionTracer, traceable, tracedInstrument, type TraceStep } from './trace';
import { GroupTracer, groupTraceable, traceFeatureDay } from './trace-group';
import {
  ENGINE_VERSION,
  SHARPE_METHOD,
  type BacktestFill,
  type BacktestOrder,
  type FillSizing,
  type ConditionBar,
  type BacktestResult,
  type BacktestTrade,
  type CycleDetail,
  type CyclePick,
  type EquityPoint,
  type InstrumentContribution,
  type PositionTimelineRow,
  type EndBook,
  type EndValuation,
  type RunPlan,
  type SelectionLog,
  type SelectionRound,
  type StoppedPosition,
} from './results';

const BACKTEST_INTERVAL_MINUTES: Record<BacktestInterval, number> = {
  '1m': 1,
  '5m': 5,
  '1h': 60,
  '1d': 1440,
};
const BAR_SIZE_TEXT: Record<BacktestInterval, string> = {
  '1m': '1-minute',
  '5m': '5-minute',
  '1h': 'hourly',
  '1d': 'daily',
};

/**
 * The back-test engine (Design v1.0 §7.2). It replays bars in time order and
 * runs the strategy through the same condition evaluator the runtime uses.
 *
 * At each bar close it:
 * 1. fills working orders against the bar that just ended;
 * 2. charges borrow, values positions and applies daily-loss and drawdown halts;
 * 3. expires and times out orders and settles each cycle's progress;
 * 4. evaluates Entry and Exit conditions on closed bars only and submits the
 *    legs whose timing is due.
 * Orders placed at a close can only fill on later bars, so no decision can
 * see the price it trades at.
 */

const ZERO = new Decimal(0);

const SIZING_MESSAGES: Record<SizingSkip, string> = {
  no_price: 'Some orders were skipped because there was no price yet',
  no_stop_distance: 'Risk-sized orders were skipped because the stop was at the current price',
  nothing_to_close: 'Some Exit legs had no position left to close',
  zero_quantity: 'Some orders were skipped because their quantity rounded to zero',
  no_atr: 'Some risk-sized entries were skipped because the ATR had too little history',
};
/** N764 (O-042): a Selection pick the cash or exposure room couldn't take. */
const NOT_FUNDED_MESSAGE =
  'Some Selection picks were met, not funded: the cash or the strategy exposure room ran out at their rank';

const RISK_MESSAGES: Record<RiskCheckCode, string> = {
  risk_active_orders: 'Orders were rejected by the maximum active orders limit',
  risk_order_size: 'Orders were rejected by the maximum order size',
  risk_exposure: 'Orders were rejected by the maximum strategy exposure',
  // Back tests have no account (ADR 0107); kept for completeness.
  risk_account_exposure: "Orders were rejected by the account's maximum exposure",
  risk_pilot_order: "Orders were rejected by the live account's pilot cap per order",
  risk_pilot_exposure: "Orders were rejected by the live account's pilot cap on exposure",
  buying_power: 'Orders were rejected for lack of buying power (no leverage)',
  risk_daily_loss: 'New entries stopped for the day after the daily loss limit was hit',
  risk_drawdown: 'New entries stopped after the maximum drawdown was hit',
  risk_open_positions: 'Orders were rejected by the maximum instruments held',
  risk_collar: 'Limit orders were rejected by the price collar',
  stale_data: 'Orders were rejected because the price was stale',
  market_closed: 'Orders were canceled because the market was closed',
  no_price: 'Orders were refused because their instrument had no price',
  // Options legs (ADR 0123).
  option_contract: 'Some options orders were skipped because no contract matched the rule',
  option_quote_missing: 'Some options orders were skipped because the contract had no price',
  option_quote_stale: 'Some options orders were skipped because the quote was old',
  option_spread_wide: 'Some options orders were skipped because the spread was wide',
  // Paper decisions only (ADR 0145); a back test never writes these.
  option_deferred: 'Some options decisions waited for the request budget',
  option_no_pick: 'Some options orders were skipped because no contract could be picked',
  option_net_floor: 'Some options sets were skipped because their net was under the floor',
  option_sit_out: 'Some options days were sat out because quotes were too wide',
  option_min_credit:
    "Some options sets were skipped because they netted less than the block's minimum credit",
  // Live only (N606): rules never run in a back test.
  account_hold: 'New entries were held by a hard error on the account',
};
const HUNDRED = new Decimal(100);

/** Why an options leg placed nothing in a back test (ADR 0123). */
const OPTION_MESSAGES = {
  option_contract:
    'Some options orders were skipped because no contract matching the leg had traded by then',
  options_uncovered_call:
    'Some calls were not sold because the cycle did not hold or have bought the 100 shares a contract that cover them',
} as const;

type LegStatus = 'waiting' | 'working' | 'filled' | 'partial' | 'failed' | 'skipped' | 'canceled';
const TERMINAL: readonly LegStatus[] = ['filled', 'partial', 'failed', 'skipped', 'canceled'];

interface Order {
  id: number;
  cycle: Cycle;
  leg: LegState;
  instrumentId: string;
  direction: Direction;
  type: PlannedOrder['orderType'];
  limit?: Decimal | undefined;
  stop?: Decimal | undefined;
  stopTriggered: boolean;
  tif: PlannedOrder['timeInForce'];
  quantity: Decimal;
  filled: Decimal;
  /**
   * The price collar's anchor (N325): the last close when it was decided, while
   * the order works in the session it was decided in; from the first bar it
   * sees in any later session, that bar's open (the release snapshot). A price
   * from an earlier session is never the anchor.
   */
  reference: Decimal;
  /** When the anchor was sampled (epoch ms). */
  referenceAt: number;
  /** The New York session date the anchor is from. */
  referenceSession: string;
  referenceSource: 'decision' | 'release_snapshot';
  /** When the order can first fill: the decision time, or the next open if the market was closed. */
  activeFrom: number;
  firstBarSeen: boolean;
  closing: boolean;
}

interface LegState {
  leg: PlannedOrder;
  /** Phase O2: a combo leg whose risk was checked with its combo, as a whole. */
  comboChecked?: boolean;
  cycle: Cycle;
  phase: PhaseName | 'flatten';
  side: OrderSide;
  status: LegStatus;
  order?: Order;
  quantity: Decimal;
  filled: Decimal;
  cost: Decimal;
  submittedAt?: number;
  filledAt?: number;
  /** For the order report: why it ended, with the figures behind it. */
  reason?: string;
  detail: Record<string, string>;
  decidedAt?: number;
  endedAt?: number;
  reference?: Decimal;
  limit?: Decimal | undefined;
  stop?: Decimal | undefined;
  /** Lowest low (buy) or highest high (sell) over the bars it worked. */
  bestPrice?: Decimal;
  barsWorking: number;
  fillCount: number;
  /** Risk-based sizing (v1.2 item 9): how the quantity was worked out. */
  sizing?: RiskSizing;
  /** N458: how the quantity was settled at the fill price. */
  fitted?: FillSizing;
}

interface CyclePosition {
  quantity: Decimal;
  /** Cash flows at actual prices (net) and before slippage (gross). */
  cash: Decimal;
  grossCash: Decimal;
  commission: Decimal;
  slippage: Decimal;
  borrow: Decimal;
  /** Entry fills only, for the average entry price that position values use. */
  entryQuantity: Decimal;
  entryCost: Decimal;
}

/** A combo's contracts, picked together by its first leg (Phase O2). */
interface ComboPick {
  /** Contract instrument id by Entry leg id, or the reason the combo was refused. */
  contracts: Map<string, string>;
  refused?: { code: string; message: string; detail: Record<string, string> } | undefined;
}

interface Cycle {
  no: number;
  /** Options combos of this cycle's Entry, by underlying (Phase O2). */
  combos?: Map<string, ComboPick>;
  /** How many times the roll rule rolled this cycle's options (Phase O3). */
  rolls?: number;
  /** What this cycle runs: the strategy, or a slot's definition (v1.2). */
  def: StrategyDefinition;
  /** The universe member or leg this cycle holds, for Selection groups and per-leg conditions. */
  slot?: Slot;
  /** The entry group that opened it (v1.2 item 8); null for the strategy's own Entry. */
  group: GroupKey;
  /** Why the cycle exited, when v1.2 exit reasons apply. */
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
  state: 'entering' | 'open' | 'exiting' | 'closed' | 'aborted';
  /** N764: the Selection round and member check that opened this pick's cycle. */
  round?: SelectionRound;
  entryRow?: ConditionBar;
  /**
   * N764 (O-042): a Selection pick the cash or exposure room couldn't take:
   * at the close it was decided at (the cycle is then dropped), or at the
   * fill (the open), where its cycle ends unfilled with this reason.
   */
  notFunded?: { when: 'close' | 'open'; needed: string; left: string };
  entryTriggeredAt?: number;
  events: Map<PhaseEvent, number>;
  legEvents: Map<string, number>;
  entryLegs: LegState[];
  exitLegs: LegState[];
  flattenLegs: LegState[];
  entries: number;
  positions: Map<string, CyclePosition>;
  exitTrigger: TriggerState;
  firstFill?: number;
  lastFill?: number;
  entryValue: Decimal;
  /** ATR stop (v1.2 item 9): the ATR when Entry was decided, and the level once filled. */
  atrAtEntry?: Decimal;
  /** Expected-move exit (ADR 0053): the move captured at entry, and the band once filled. */
  moveAtEntry?: Decimal;
  /** Trailing stop (ADR 0059): the best close since Entry filled, from the entry price. */
  trailPeak?: Decimal;
  /** Off best close since entry (N217): each holding's best close and the close last checked. */
  peaks?: Map<string, { peak: Decimal; close: Decimal; at: number }>;
  /** Trading days since Entry first filled, as of the last Check Exit (N221). */
  daysHeld?: number;
  /** ATRs and expected moves when Entry was decided, by instrument (N221). */
  atrsAtEntry?: Map<string, Record<number, Decimal>>;
  movesAtEntry?: Map<string, Partial<Record<1 | 5, Decimal>>>;
  /** Why a group picked this cycle's stock, for the cycle card (N219). */
  pick?: CyclePick;
  /** The trailing stop's last check, for the cycle card (N166). */
  trail?: {
    percent: string;
    long: boolean;
    entryPrice: Decimal;
    peak: Decimal;
    level: Decimal;
    close: Decimal;
    time: number;
    checks: number;
    hit: boolean;
  };
  expectedMove?: {
    movePct: Decimal;
    multiple: string;
    horizon: 1 | 5;
    side: 'either' | 'gain' | 'loss';
    entryPrice: Decimal;
    lower: Decimal;
    upper: Decimal;
    long: boolean;
  };
  atrStop?: {
    atr: Decimal;
    atrMultiple: string;
    entryPrice: Decimal;
    level: Decimal;
    long: boolean;
  };
}

export interface SimulationInput {
  definition: StrategyDefinition;
  instruments: ReadonlyMap<string, InstrumentRef>;
  inputs: BacktestInputs;
  data: LoadedData;
  /** A Selection group's universe, resolved to instrument ids (v1.2 item 1). */
  members?: readonly string[];
  /**
   * Point-in-time membership (N324, ADR 0112): each member's spans in the
   * group. When given, a selection on a day ranks only that day's members.
   */
  memberSpans?: ReadonlyMap<string, readonly MembershipSpan[]>;
  /**
   * Contracts and their daily bars, for a strategy whose legs trade options
   * (options brief §11, ADR 0123). Absent for every other strategy.
   */
  optionsData?: OptionsBacktestData;
  /** Told the contracts whose bars a pick needed and didn't have, so the loader can fetch them. */
  onOptionBarsNeeded?: (symbols: readonly string[]) => void;
  /**
   * N774 (spec Dec 18 Q4): called on each step with the bars done and the total, so the
   * worker can show progress and its heartbeat can tell a long run from a stuck one.
   * Must be cheap: it runs synchronously inside the loop.
   */
  onProgress?: (done: number, total: number) => void;
}

/** Rounds of a selection log kept in a result, so results stay small. */
export const MAX_SELECTION_ROUNDS = 400;

class Warnings {
  private readonly map = new Map<string, { message: string; count: number }>();
  add(code: string, message: string, count = 1) {
    const w = this.map.get(code);
    if (w) w.count += count;
    else this.map.set(code, { message, count });
  }
  list() {
    return [...this.map].map(([code, w]) => ({ code, ...w }));
  }
}

const iso = (t: number) => new Date(t).toISOString();
const dec = (d: Decimal | undefined, places = 4) =>
  d === undefined ? null : d.toDecimalPlaces(places).toString();

function legOrderFor(def: StrategyDefinition, phase: PhaseName): PlannedOrder[] {
  const orders = def[phase].orders;
  if (def.execution.multiLegPolicy === 'concurrent' || !def.execution.legOrder) return orders;
  const rank = new Map(def.execution.legOrder.map((id, i) => [id, i]));
  return [...orders].sort(
    (a, b) =>
      (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  );
}

export function simulate({
  definition: stored,
  instruments,
  inputs: given,
  data,
  members = [],
  memberSpans,
  optionsData,
  onOptionBarsNeeded,
  onProgress,
}: SimulationInput): BacktestResult {
  // N1005: bracket execution runs at the costs its rules pin (O1); others' inputs are unchanged.
  const inputs = pinnedBracketInputs(stored, given);
  // N1005 (ADR 0266): bracket execution has its own order rules, in one place for every path.
  if (stored.bracket)
    return simulateBracket({
      definition: stored,
      instruments,
      inputs,
      data,
      members,
      ...(memberSpans ? { memberSpans } : {}),
    });
  // "% of initial capital" legs trade as the dollars they come to at this run's capital (N534).
  const def = bindCapital(stored, inputs.initialCapital);
  const warnings = new Warnings();
  // N786: option fills moved inside what was possible that day, by why.
  const fillProblems = new Map<OptionFillProblem, number>();
  // Options (ADR 0123): contracts become instruments as the resolver picks them.
  const optionLegs =
    !!optionsData && [...def.entry.orders, ...def.exit.orders].some((o) => isOptionLeg(o));
  if (optionLegs) {
    instruments = new Map(instruments);
    warnings.add('options_pricing', OPTIONS_BACKTEST_LABEL);
  }
  const contractRefs = instruments as Map<string, InstrumentRef>;
  const optionsNeeded = new Set<string>();
  const mode = slotModeOf(def);
  const schedule = scheduleOf(def);
  const calendar = isCalendarSchedule(schedule);
  /** Check Exit (ADR 0073); undefined checks Exit on every run bar, as before schema 3. */
  const exitSchedule = exitScheduleOf(def);
  /** Back tests step on regular-session bar ends: before the open is checked at the prior close (N227). */
  const scheduleOptions = { beforeOpenAtClose: true };
  /** The group What to trade names, as the engine runs it (ADR 0073). */
  const selection = selectionOf(def);
  /** Whether Exit when reads each holding's best close since entry (N217). */
  // Exit when may read values kept for each holding (N217, N221).
  const holding = holdingReads(def);
  /** A group's Enter when that reads "this stock" is checked per candidate (ADR 0073). */
  const perCandidateEntry = mode === 'selection' && readsThisInstrument(def.entry.condition);
  /** v1.2 features in use: results then say why each cycle exited. */
  const v12 =
    optionLegs ||
    mode !== 'none' ||
    calendar ||
    (def.exit.rules?.length ?? 0) > 0 ||
    def.execution.flattenAtSessionEnd === true ||
    !!def.risk.trailingStopPct;
  for (const w of data.warnings) warnings.add(`data:${w}`, w);
  const watchOnly = watchOnlyInstruments(instruments);
  let series = realSeries(data.series, instruments, watchOnly);
  if (optionLegs && optionsData) {
    const withContracts = new Map(series);
    for (const [sym, bars] of optionsData.bars)
      withContracts.set(
        seriesKey({
          instrumentId: optionInstrumentId(sym),
          interval: inputs.interval,
          adjustment: inputs.adjustment,
          session: 'regular',
        }),
        [...bars],
      );
    series = withContracts;
  }
  const view = new MarketView(
    series,
    watchOnly,
    data.fundamentals,
    data.options,
    data.events,
    data.ml,
  );
  const ex = def.execution;
  const risk = def.risk;
  const slippageBps = new Decimal(inputs.slippageBps);
  const perShare = new Decimal(inputs.commissionPerShare);
  const minCommission = new Decimal(inputs.commissionMin);
  const maxVolumePct = new Decimal(inputs.maxVolumePct);
  const borrowRate = new Decimal(inputs.borrowRatePct).div(100).div(252);
  const initial = new Decimal(inputs.initialCapital);

  const allSeries = seriesExprs(def, members);
  if (allSeries.some((e) => SUBSTITUTED_FIELDS.includes(e.field))) {
    warnings.add(
      'quote_fields',
      'Bars have no quotes, so last, bid, ask and mid use the bar close and VWAP uses the typical price',
    );
  }

  const execKey = (instrumentId: string) =>
    seriesKey({
      instrumentId,
      interval: inputs.interval,
      adjustment: inputs.adjustment,
      session: 'regular',
    });
  const usedInstruments = new Set<string>(strategyInstruments(def, members));
  const symbol = (id: string) => instruments.get(id)?.symbol ?? '?';
  const lot = (id: string) => new Decimal(instruments.get(id)?.lotSize ?? '1');
  /** A contract's multiplier (100); undefined for stocks and ETFs, whose amounts stay as they are. */
  const multiplierOf = (id: string) => instruments.get(id)?.multiplier;
  /** Money for a quantity × price: × the multiplier for a contract only (§5.7). */
  const money = (amount: Decimal, id: string) => effectivePrice(amount, multiplierOf(id));
  const isOption = (id: string) => instruments.get(id)?.assetClass === 'option';

  // The clock: every execution bar end inside the requested dates.
  // Carried bars count here (N801): a run of one stock still has the days it did not trade.
  const stepSet = new Set<number>();
  for (const id of usedInstruments) {
    // An index is only watched: its bars never set the clock (v1.2 item 5).
    if (watchOnly.has(id)) continue;
    for (const bar of data.series.get(execKey(id)) ?? []) {
      const day = nyDate(bar.start);
      if (day >= inputs.from && day <= inputs.to) stepSet.add(Date.parse(bar.end));
    }
  }
  const steps = [...stepSet].sort((a, b) => a - b);
  /**
   * Flatten at session end (N256): the last step of each regular session, at
   * or before its close (13:00 on early-close days). The run's final day
   * counts only when its last bar reaches the close.
   */
  const sessionEnds = new Set<number>();
  if (def.execution.flattenAtSessionEnd) {
    const lastByDay = new Map<string, number>();
    for (const t of steps) {
      const day = nyDate(iso(t - 1));
      const session = regularSession(day);
      if (session && t <= Date.parse(session.close)) lastByDay.set(day, t);
    }
    const finalDay = steps.length > 0 ? nyDate(iso((steps.at(-1) as number) - 1)) : '';
    for (const [day, t] of lastByDay) {
      const close = Date.parse(regularSession(day)?.close ?? '');
      if (day !== finalDay || t === close) sessionEnds.add(t);
    }
  }
  if (steps.length === 0) warnings.add('no_bars', 'There are no bars in the selected dates');
  // A bar cadence finer than the run's bars can only check Entry once a run bar
  // (N184); a check after the open waits for the first run bar ending after it (N226).
  const runMinutes = BACKTEST_INTERVAL_MINUTES[inputs.interval];
  // Options run on daily bars whatever the check time (N446): say so in plain words.
  const optionsDaily = inputs.interval === '1d' && hasOptionLegs(def);
  const finerWarning = (phase: 'Entry' | 'Exit', sched: Schedule): string => {
    if (optionsDaily)
      return `${phase} is set to "${scheduleLabel(sched)}", but options back tests run on daily bars (Alpaca keeps contract prices by the day), so ${phase} was checked at each day's close. Paper runs keep the set time`;
    const bars = BAR_SIZE_TEXT[inputs.interval];
    const when =
      sched.which === 'every'
        ? `once a ${bars} bar`
        : `at the end of the first ${bars} bar ending after that`;
    return `${phase} is set to "${scheduleLabel(sched)}", but this run steps on ${bars} bars, so ${phase} was checked ${when}`;
  };
  const cadence = scheduleBarMinutes(schedule);
  if (cadence !== undefined && cadence < runMinutes)
    warnings.add('schedule_finer_than_bars', finerWarning('Entry', schedule));
  const exitCadence = scheduleBarMinutes(exitSchedule);
  if (exitSchedule && exitCadence !== undefined && exitCadence < runMinutes)
    warnings.add('exit_schedule_finer_than_bars', finerWarning('Exit', exitSchedule));
  if (exitSchedule && isCalendarSchedule(exitSchedule) && (def.exit.rules?.length ?? 0) > 0)
    warnings.add(
      'exit_schedule_calendar',
      `Exit is checked only on "${scheduleLabel(exitSchedule)}", so the exit rules wait for that date too`,
    );
  // Options metrics read end-of-day signals: say how many bars had one (options brief v2 §5.3).
  if (data.options && steps.length > 0)
    for (const c of optionsCoverage(steps, data.options, symbol))
      warnings.add(`options_coverage:${c.instrumentId}`, describeCoverage(c));
  // Earnings metrics read the latest release: say how many bars had one (ADR 0058).
  if (data.events && steps.length > 0)
    for (const c of describeEarningsCoverage(steps, data.events, symbol))
      warnings.add(`earnings_coverage:${c.instrumentId}`, c.text);

  let cash = initial;
  const portfolio = new Map<string, Decimal>();
  const cycles: Cycle[] = [];
  const orders: Order[] = [];
  const fills: BacktestFill[] = [];
  const equity: EquityPoint[] = [];
  const allLegs: LegState[] = [];
  const entryConditions = new ConditionRecorder(def.entry.condition, def.entry.trigger);
  const exitConditions = new ConditionRecorder(def.exit.condition, def.exit.trigger);
  /** Entry groups (v1.2 item 8): the strategy's own first, then each of `groups`. */
  const twoSided = isTwoSided(def);
  const groups = entryGroups(def).map((g) => ({
    ...g,
    /** The Entry trigger and the timed legs it used, as the paper runtime keeps them. */
    entry: newRuntimeTriggerState() as RuntimeTriggerState,
    entryRec:
      g.key === null
        ? entryConditions
        : new ConditionRecorder(g.definition.entry.condition, g.definition.entry.trigger),
    exitRec:
      g.key === null
        ? exitConditions
        : new ConditionRecorder(g.definition.exit.condition, g.definition.exit.trigger),
  }));
  const ownGroup = groups[0];
  if (!ownGroup) throw new Error('A strategy always has its own entry group');
  const groupOf = (c: Cycle) => groups.find((g) => g.key === c.group) ?? ownGroup;
  let orderSeq = 0;
  let submitted = 0;
  /** Holdings closed because their bars stop (ADR 0217), and each instrument's stops once read. */
  const stoppedPositions: StoppedPosition[] = [];
  const barStops = new Map<string, ReadonlyMap<number, string | null>>();
  let commissionTotal = ZERO;
  let slippageTotal = ZERO;
  let borrowTotal = ZERO;
  let currentDay = '';
  let dayStartEquity = initial;
  let dailyHalt = false;
  let drawdownHalt = false;
  let peak = initial;
  /** The strategy trailing stop (N290, ADR 0099): its best while holding. */
  let trail: StrategyTrailState | undefined;
  /**
   * N997 (ADR 0258, Strategy Tune 1a): a traced run of one traded asset on daily bars keeps a
   * row per session; other runs ignore `trace`.
   */
  const tracer =
    inputs.trace === true && !optionLegs && traceable(def, inputs.interval)
      ? new SessionTracer(tracedInstrument(def) as string)
      : undefined;
  /** N998 (ADR 0259, Strategy Tune 1b): a traced Selection group run with Enter when per member. */
  const groupTracer =
    inputs.trace === true && !optionLegs && !tracer && groupTraceable(def, inputs.interval)
      ? new GroupTracer(
          members,
          (id) => symbol(id),
          [...instruments].find(([, r]) => r.symbol === 'SPY')?.[0],
        )
      : undefined;
  /** Whether the stop fired on this step: no new Entry then. */
  let trailHalt = false;
  let unknownEntrySteps = 0;
  let staleSteps = 0;

  const mark = (id: string) => view.latest(execKey(id))?.close;
  const positionValue = () => {
    let gross = ZERO;
    let net = ZERO;
    const held: HeldContract[] = [];
    for (const [id, q] of portfolio) {
      const px = mark(id);
      if (!px || q.isZero()) continue;
      net = net.plus(money(q.times(px), id));
      // Phase O2: contracts count what they can still lose by expiry (a combo its max loss).
      const option = instruments.get(id)?.option;
      if (option) {
        held.push({ ...option, quantity: q, mark: px, multiplier: multiplierOf(id) ?? '100' });
        continue;
      }
      gross = gross.plus(money(q.abs().times(px), id));
    }
    if (held.length > 0) gross = gross.plus(heldOptionsExposure(held));
    return { gross, net };
  };
  const equityNow = () => cash.plus(positionValue().net);

  // The position timeline (ADR 0133, N452): the book after each fill.
  const timeline: PositionTimelineRow[] = [];
  /** Average cost per share of what each instrument holds, for the timeline. */
  const avgCost = new Map<string, Decimal>();
  /** Cash moved since the last row without a fill (borrow). */
  let carry = ZERO;
  const SIDE_WORDS: Record<BacktestFill['side'], string> = {
    buy: 'bought',
    sell: 'sold',
    sell_short: 'sold short',
    buy_to_cover: 'bought to cover',
    reduce: 'reduced',
    close: 'closed',
  };
  /** Instrument ids by the symbol timeline holdings carry, for the date-close marks (N460). */
  const idOfSymbol = new Map<string, string>();
  function snapshot(fill: BacktestFill, delta: Decimal, cashEffect: Decimal) {
    const held: PositionTimelineRow['after']['holdings'] = [];
    for (const [id, q] of portfolio) {
      if (q.isZero()) continue;
      idOfSymbol.set(symbol(id), id);
      const px = mark(id);
      held.push({
        label: isOption(id) ? symbol(id) : `${symbol(id)} shares`,
        symbol: symbol(id),
        qty: q.toNumber(),
        cost: (avgCost.get(id) ?? ZERO).toDecimalPlaces(4).toString(),
        mark: px ? px.toDecimalPlaces(4).toString() : null,
        value: px ? money(q.times(px), id).toDecimalPlaces(2).toString() : '0',
      });
    }
    const { gross, net } = positionValue();
    const row: PositionTimelineRow = {
      seq: timeline.length + 1,
      on: nyDate(fill.time),
      kind: 'fill',
      block: null,
      text: `${fill.legLabel ?? fill.phase}: ${SIDE_WORDS[fill.side]} ${fill.quantity} ${fill.symbol} at $${fill.price}`,
      change: {
        label: fill.symbol,
        symbol: fill.symbol,
        qty: delta.toNumber(),
        price: fill.price,
        cashEffect: cashEffect.toDecimalPlaces(2).toString(),
      },
      after: {
        cash: cash.toDecimalPlaces(2).toString(),
        reserved: '0',
        free: cash.toDecimalPlaces(2).toString(),
        holdings: held,
        equity: cash.plus(net).toDecimalPlaces(2).toString(),
        exposure: gross.toDecimalPlaces(2).toString(),
      },
    };
    if (!carry.isZero()) row.carry = carry.toDecimalPlaces(2).toString();
    carry = ZERO;
    timeline.push(row);
  }
  const working = () => orders.filter((o) => o.leg.status === 'working');
  /**
   * Opening stock orders decided but not yet filled, at the price they were
   * decided at (N728): they count against buying power and the strategy
   * exposure limit like held positions, as paper counts working orders, so a
   * day's batch can't commit the same cash more than once.
   */
  const pendingOpeningGross = () => {
    let g = ZERO;
    for (const o of working()) {
      if (o.closing || o.leg.phase === 'flatten' || o.leg.comboChecked) continue;
      if (isOption(o.instrumentId)) continue;
      const left = o.quantity.minus(o.filled);
      if (left.lte(0)) continue;
      g = g.plus(money(left.times(o.leg.reference ?? o.reference), o.instrumentId));
    }
    return g;
  };

  const position = (c: Cycle, id: string): CyclePosition => {
    let p = c.positions.get(id);
    if (!p) {
      p = {
        quantity: ZERO,
        cash: ZERO,
        grossCash: ZERO,
        commission: ZERO,
        slippage: ZERO,
        borrow: ZERO,
        entryQuantity: ZERO,
        entryCost: ZERO,
      };
      c.positions.set(id, p);
    }
    return p;
  };

  /**
   * Minutes held (N255): whole minutes from the cycle's earliest Entry fill to
   * the end of the bar being evaluated.
   */
  const minutesHeld = (c: Cycle): { minutesHeld?: number } => {
    const opened = c.events.get('entry_partial_fill');
    return opened === undefined || view.time < opened
      ? {}
      : { minutesHeld: Math.floor((view.time - opened) / 60_000) };
  };

  /** The market view plus this cycle's positions, for Exit rules and Exit order prices. */
  const cycleView = (c: Cycle): SeriesResolver => {
    const r = withPositions(view, (id) => {
      const p = c.positions.get(id);
      if (!p || p.entryQuantity.isZero()) return undefined;
      const k = c.peaks?.get(id);
      const atr = c.atrsAtEntry?.get(id);
      const move = c.movesAtEntry?.get(id);
      return {
        quantity: p.quantity,
        averagePrice: p.entryCost.div(p.entryQuantity),
        ...(k ? { peak: k.peak, checkClose: k.close, checkCloseAt: k.at } : {}),
        ...(c.firstFill === undefined ? {} : { openedAt: c.firstFill }),
        ...(c.daysHeld === undefined ? {} : { daysHeld: c.daysHeld }),
        ...minutesHeld(c),
        ...(atr ? { atrAtEntry: atr } : {}),
        ...(move ? { moveAtEntry: move } : {}),
      };
    });
    // A slot's rules read "this instrument" as the slot's own (v1.2).
    return c.slot ? withContext(r, c.slot.instrumentId) : r;
  };

  // ---------------------------------------------------------------------------
  // Orders

  function endLeg(
    leg: LegState,
    status: LegStatus,
    now: number,
    code?: string,
    message?: string,
    detail: Record<string, string> = {},
  ) {
    if (TERMINAL.includes(leg.status)) return;
    leg.status = leg.filled.gt(0) && status !== 'filled' ? 'partial' : status;
    if (code && message) warnings.add(code, message);
    if (code) {
      leg.reason = code;
      leg.detail = detail;
    }
    leg.endedAt = now;
    if (leg.status === 'filled') leg.filledAt = now;
  }

  /** Reacts to a leg that ended without filling fully, per the multi-leg policy (§6.7). */
  function onLegProblem(c: Cycle, leg: LegState, now: number) {
    if (leg.phase === 'flatten') return;
    const phaseLegs = leg.phase === 'entry' ? c.entryLegs : c.exitLegs;
    if (c.def[leg.phase].orders.length < 2) return;
    warnings.add('leg_failed', 'A leg of a multi-leg plan did not fill completely in time');
    if (ex.onLegFailure === 'leave_and_alert') return;
    const because = { leg: leg.leg.legLabel };
    for (const other of phaseLegs) {
      if (other === leg) continue;
      if (other.status === 'waiting' || other.status === 'working')
        endLeg(other, 'canceled', now, 'other_leg_failed', undefined, because);
    }
    if (ex.onLegFailure === 'flatten_filled') flatten(c, now);
  }

  function flatten(c: Cycle, now: number) {
    for (const [id, p] of c.positions) {
      if (p.quantity.isZero()) continue;
      const side: OrderSide = p.quantity.gt(0) ? 'sell' : 'buy_to_cover';
      const leg: LegState = {
        cycle: c,
        detail: {},
        barsWorking: 0,
        fillCount: 0,
        decidedAt: now,
        leg: {
          id: `flatten-${id}`,
          legLabel: `Close ${symbol(id)}`,
          instrumentId: id,
          accountId: '',
          side,
          quantity: { type: 'units', value: p.quantity.abs().toString(), rounding: 'down' },
          orderType: 'market',
          timeInForce: 'day',
          timing: { mode: 'immediate' },
        },
        phase: 'flatten',
        side,
        status: 'waiting',
        quantity: p.quantity.abs(),
        filled: ZERO,
        cost: ZERO,
      };
      c.flattenLegs.push(leg);
      allLegs.push(leg);
      placeOrder(c, leg, p.quantity.abs(), p.quantity.gt(0) ? 'sell' : 'buy', true, now);
    }
    warnings.add('flattened', 'Filled legs were closed after another leg failed');
  }

  function activeFromFor(now: number): number | undefined {
    const day = nyDate(iso(now));
    const session = regularSession(day);
    if (session && now >= Date.parse(session.open) && now < Date.parse(session.close)) return now;
    if (ex.marketHoursPolicy === 'cancel') return undefined;
    if (ex.marketHoursPolicy === 'extended_if_supported') {
      warnings.add(
        'no_extended_hours',
        'The data has no extended-hours bars, so orders waited for the regular session',
      );
    }
    const next =
      session && now < Date.parse(session.open) ? session : regularSession(nextTradingDay(day));
    return next ? Date.parse(next.open) : undefined;
  }

  function placeOrder(
    c: Cycle,
    leg: LegState,
    quantity: Decimal,
    direction: Direction,
    closing: boolean,
    now: number,
    prices: { limit?: Decimal | undefined; stop?: Decimal | undefined } = {},
  ): boolean {
    const activeFrom = activeFromFor(now);
    if (activeFrom === undefined) {
      endLeg(
        leg,
        'failed',
        now,
        'market_closed',
        'Orders were canceled because the market was closed',
      );
      return false;
    }
    const order: Order = {
      id: ++orderSeq,
      cycle: c,
      leg,
      instrumentId: leg.leg.instrumentId,
      direction,
      type: leg.leg.orderType,
      limit: prices.limit,
      stop: prices.stop,
      stopTriggered: false,
      tif: leg.leg.timeInForce,
      quantity,
      filled: ZERO,
      reference: mark(leg.leg.instrumentId) ?? ZERO,
      referenceAt: now,
      // Decided outside the session (held for an open): no session's anchor yet,
      // so the first bar it can fill on sets it.
      referenceSession: activeFrom === now ? nyDate(iso(now)) : '',
      referenceSource: 'decision',
      activeFrom,
      firstBarSeen: false,
      closing,
    };
    leg.reference = order.reference;
    leg.limit = prices.limit;
    leg.stop = prices.stop;
    orders.push(order);
    submitted += 1;
    leg.order = order;
    leg.quantity = quantity;
    leg.status = 'working';
    leg.submittedAt = activeFrom;
    c.legEvents.set(`${leg.leg.id}:submitted`, activeFrom);
    if (leg.phase === 'entry' && !c.events.has('entry_submitted'))
      c.events.set('entry_submitted', activeFrom);
    return true;
  }

  const reject = (
    leg: LegState,
    now: number,
    code: string,
    message: string,
    detail: Record<string, string> = {},
  ) => {
    endLeg(leg, 'failed', now, code, message, detail);
    return false;
  };

  /**
   * Phase O2: a combo's contracts, picked once per cycle by its first leg, on
   * the expiry that leg chose, and its risk checked as a whole: the order,
   * exposure and account limits see its max loss at the contracts' closes,
   * buying power the full width (§§7.3, 8.1). A refusal refuses every leg.
   */
  function pickCombo(
    c: Cycle,
    combo: ReturnType<typeof optionCombos>[number],
    now: number,
  ): ComboPick {
    c.combos ??= new Map();
    const known = c.combos.get(combo.underlyingId);
    if (known) return known;
    const out: ComboPick = { contracts: new Map() };
    c.combos.set(combo.underlyingId, out);
    const refuse = (code: string, message: string, detail: Record<string, string> = {}) => {
      out.refused = { code, message, detail };
      return out;
    };
    const price = mark(combo.underlyingId);
    if (!optionsData || !price || price.lte(0))
      return refuse('no_price', 'Some orders were skipped because there was no price yet');
    let expiry: string | undefined;
    const legs: {
      right: 'call' | 'put';
      strike: string;
      units: number;
      sign: number;
      close: Decimal;
    }[] = [];
    for (const o of combo.legs) {
      const pick = pickContract(
        optionsData,
        o,
        { symbol: symbol(combo.underlyingId), price },
        nyDate(iso(now)),
        expiry,
      );
      if (!pick.ok) {
        if (pick.code === 'option_bars_needed') {
          optionsNeeded.add(pick.symbol);
          for (const m of pick.more ?? []) optionsNeeded.add(m);
        }
        return refuse('option_contract', OPTION_MESSAGES.option_contract, { value: pick.message });
      }
      expiry ??= pick.contract.expiry;
      const id = optionInstrumentId(pick.contract.symbol);
      if (!contractRefs.has(id))
        contractRefs.set(id, contractRef(combo.underlyingId, pick.contract));
      out.contracts.set(o.id, id);
      const close = mark(id);
      if (!close)
        return refuse('no_price', 'Some orders were skipped because there was no price yet');
      legs.push({
        right: pick.contract.right,
        strike: pick.contract.strike,
        units: Number(o.quantity.type === 'units' ? o.quantity.value : 0),
        sign: legSign(o),
        close,
      });
    }
    const sets = gcd(legs.map((l) => l.units));
    if (sets < 1) return refuse('option_contract', OPTION_MESSAGES.option_contract);
    const comboLegs = legs.map((l) => ({
      right: l.right,
      strike: l.strike,
      quantity: (l.sign * l.units) / sets,
    }));
    const net = legs
      .reduce((s, l) => s.plus(l.close.times((l.sign * l.units) / sets)), ZERO)
      .toDecimalPlaces(2);
    const perSetLoss = comboMaxLoss(comboLegs, net);
    const perSetReserve = comboBuyingPower(comboLegs, net);
    if (!perSetLoss || !perSetReserve)
      return refuse('option_contract', OPTION_MESSAGES.option_contract);
    const atRisk = perSetLoss.times(sets);
    const checked = checkPreTradeRisk({
      risk,
      closing: false,
      quantity: new Decimal(sets),
      referencePrice: net.abs().gt(0) ? net.abs() : new Decimal('0.01'),
      limitPrice: net.abs(),
      multiplier: 100,
      combo: { atRisk, buyingPower: perSetReserve.times(sets) },
      activeOrders: working().length,
      grossExposure: positionValue().gross,
      equity: equityNow(),
      dailyLossHit: dailyHalt,
      drawdownHit: drawdownHalt,
      openPositions: [...portfolio.values()].filter((q) => !q.isZero()).length,
      instrumentHeld: false,
    });
    if (!checked.ok && checked.code) {
      const failed = checked.checks.find((x) => !x.passed);
      const detail: Record<string, string> = {};
      if (failed?.limit !== undefined) detail.limit = failed.limit;
      if (failed?.value !== undefined) detail.value = failed.value;
      return refuse(checked.code, RISK_MESSAGES[checked.code], detail);
    }
    return out;
  }

  /** Sizes, risk-checks and places one leg (§6.6, §8.6). */
  function submitLeg(c: Cycle, leg: LegState, now: number): boolean {
    leg.decidedAt = now;
    // An options leg trades a contract (ADR 0123): an Entry picks it from the
    // contracts known on this date, an Exit closes the one its Entry holds.
    if (isOptionLeg(leg.leg)) {
      if (!optionsData) return reject(leg, now, 'option_contract', OPTION_MESSAGES.option_contract);
      const spec = leg.leg;
      let contractId: string | undefined;
      const combo =
        leg.phase === 'entry'
          ? optionCombos(c.def.entry.orders).find((x) => x.legs.some((l) => l.id === spec.id))
          : undefined;
      if (combo) {
        // Phase O2: the first of a combo's legs picks every leg's contract on one
        // expiry and checks the combo's risk as a whole; the others use its picks.
        const picked = pickCombo(c, combo, now);
        if (picked.refused)
          return reject(
            leg,
            now,
            picked.refused.code,
            picked.refused.message,
            picked.refused.detail,
          );
        contractId = picked.contracts.get(spec.id);
        if (!contractId)
          return reject(leg, now, 'option_contract', OPTION_MESSAGES.option_contract);
        leg.comboChecked = true;
      } else if (leg.phase === 'entry') {
        const price = mark(spec.instrumentId);
        if (!price || price.lte(0))
          return reject(
            leg,
            now,
            'no_price',
            'Some orders were skipped because there was no price yet',
          );
        const pick = pickContract(
          optionsData,
          spec,
          { symbol: symbol(spec.instrumentId), price },
          nyDate(iso(now)),
        );
        if (!pick.ok) {
          if (pick.code === 'option_bars_needed') optionsNeeded.add(pick.symbol);
          return reject(leg, now, 'option_contract', OPTION_MESSAGES.option_contract, {
            value: pick.message,
          });
        }
        contractId = optionInstrumentId(pick.contract.symbol);
        if (!contractRefs.has(contractId))
          contractRefs.set(contractId, contractRef(spec.instrumentId, pick.contract));
      } else {
        // Contracts other Exit legs of this round already close are passed over (Phase O2).
        const taken = new Set(
          c.exitLegs.filter((l) => l !== leg && l.order).map((l) => l.leg.instrumentId),
        );
        contractId = heldOption(c.positions, instruments, spec, taken);
        if (!contractId) {
          endLeg(leg, 'skipped', now);
          return false;
        }
      }
      // The leg now names its contract; the app prices it, so no limit or stop of its own.
      const { option: _spec, limitPrice: _l, stopPrice: _s, ...rest } = spec;
      void _spec;
      void _l;
      void _s;
      leg.leg = {
        ...rest,
        instrumentId: contractId,
        orderType: 'market',
        quantity: { ...spec.quantity, rounding: 'down' },
      };
    }
    const o = leg.leg;
    const ref = mark(o.instrumentId);
    if (!ref || ref.lte(0))
      return reject(
        leg,
        now,
        'no_price',
        'Some orders were skipped because there was no price yet',
      );
    const pos = position(c, o.instrumentId).quantity;
    const prices = cycleView(c);
    const price = (e: PlannedOrder['limitPrice']) => (e ? evaluateExpr(e, prices) : undefined);
    const limit = price(o.limitPrice);
    const stop = price(o.stopPrice);
    leg.reference = ref;
    leg.limit = limit;
    leg.stop = stop;
    if ((o.limitPrice && !limit) || (o.stopPrice && !stop)) {
      return reject(
        leg,
        now,
        'price_unavailable',
        'Some orders were skipped because their limit or stop price could not be computed',
      );
    }

    // A rebalance sells and buys on the same bar: what is being closed doesn't
    // count against buying power for the new entries (v1.2 slots only).
    const closingGross = closingGrossNow(c);
    // ATR stop (v1.2 item 9): the ATR as of the bar Entry is decided on.
    const stopDistance = leg.phase === 'entry' ? atrStopDistance(c.def) : undefined;
    if (stopDistance && c.atrAtEntry === undefined) {
      const instrument = atrStopInstrument(c.def);
      const atr = instrument
        ? evaluateExpr(atrExpr(instrument, stopDistance.atrPeriod, inputs.adjustment), view)
        : undefined;
      if (atr) c.atrAtEntry = atr;
      else
        warnings.add(
          'atr_stop_unset',
          'Some positions had no ATR stop because the ATR had too little history at entry',
        );
    }
    // Exit when's ATRs and expected moves at entry (N221): fixed as the rules fix
    // theirs, on the bar Entry is decided, for each Entry leg's instrument.
    if (leg.phase === 'entry') fixAtEntry(c);
    // Expected-move exit (ADR 0053): the options signal as of the bar Entry is decided on.
    const moveRule = leg.phase === 'entry' ? expectedMoveRuleOf(c.def) : undefined;
    if (moveRule && c.moveAtEntry === undefined) {
      const instrument = atrStopInstrument(c.def);
      const move = instrument
        ? evaluateExpr(expectedMoveExpr(instrument, moveRule.horizon), view)
        : undefined;
      if (move && move.gt(0)) c.moveAtEntry = move;
      else
        warnings.add(
          'expected_move_unset',
          'Some positions had no expected-move exit because no options signal was recorded at entry',
        );
    }
    // Risk-based sizing (v1.2 item 9) is capped to the limits, never past them.
    // The Entry's one risk distance (ADR 0049).
    const riskDistance = sizesFromAtr(o) ? c.def.entry.risk : undefined;
    const sized = sizeOrder({
      order: o,
      referencePrice: ref,
      stopPrice: stop,
      equity: equityNow(),
      position: pos,
      lotSize: lot(o.instrumentId),
      multiplier: multiplierOf(o.instrumentId),
      ...(riskDistance && leg.phase === 'entry'
        ? {
            atr: evaluateExpr(
              atrExpr(o.instrumentId, riskDistance.atrPeriod, inputs.adjustment),
              view,
            ),
            distance: riskDistance,
            cap: riskSizingCap(
              risk,
              equityNow(),
              positionValue().gross.minus(closingGross).plus(pendingOpeningGross()),
            ),
          }
        : {}),
    });
    if (sized.sizing) leg.sizing = sized.sizing;
    if (!sized.ok) {
      if (sized.code === 'no_stop_distance')
        return reject(leg, now, sized.code, SIZING_MESSAGES[sized.code]);
      endLeg(leg, 'skipped', now, sized.code, SIZING_MESSAGES[sized.code]);
      return false;
    }
    const { quantity: qty, direction, closing } = sized;
    leg.quantity = qty;

    // Pre-trade risk checks (§8.6), shared with paper execution. A combo leg's
    // were made for the combo as a whole when its contracts were picked (Phase O2).
    if (leg.comboChecked) return placeOrder(c, leg, qty, direction, closing, now, { limit, stop });
    // Phase O3: a call sold alone needs the shares that cover it, bought or being
    // bought in this cycle; a put sold alone counts its strike less the premium,
    // and the cash an assignment needs is checked against buying power.
    let sold: { atRisk: Decimal; buyingPower: Decimal } | undefined;
    const contract = instruments.get(o.instrumentId)?.option;
    if (contract && leg.phase === 'entry' && o.side === 'sell_short') {
      const u = contract.underlyingId;
      const buying = c.entryLegs
        .filter((l) => l.order && l.leg.instrumentId === u && l.order.direction === 'buy')
        .reduce((n, l) => n.plus(l.order ? l.order.quantity.minus(l.order.filled) : ZERO), ZERO);
      const r = soldOptionRisk({
        right: contract.right,
        strike: contract.strike,
        contracts: qty,
        limit: ref,
        sharesHeld: position(c, u).quantity.plus(buying),
        multiplier: multiplierOf(o.instrumentId),
      });
      if (!r.ok)
        return reject(leg, now, r.code, OPTION_MESSAGES.options_uncovered_call, {
          limit: r.needed.toString(),
          value: r.held.toString(),
        });
      sold = { atRisk: r.atRisk, buyingPower: r.buyingPower };
    }
    const checked = checkPreTradeRisk({
      risk,
      closing,
      quantity: qty,
      referencePrice: ref,
      limitPrice: limit,
      multiplier: multiplierOf(o.instrumentId),
      activeOrders: working().length,
      grossExposure: positionValue().gross.minus(closingGross).plus(pendingOpeningGross()),
      equity: equityNow(),
      dailyLossHit: dailyHalt,
      drawdownHit: drawdownHalt,
      openPositions: [...portfolio.values()].filter((q) => !q.isZero()).length,
      instrumentHeld: !(portfolio.get(o.instrumentId) ?? ZERO).isZero(),
      ...(sold ? { combo: sold } : {}),
    });
    if (!checked.ok && checked.code) {
      const failed = checked.checks.find((x) => !x.passed);
      const detail: Record<string, string> = {};
      if (failed?.limit !== undefined) detail.limit = failed.limit;
      if (failed?.value !== undefined) detail.value = failed.value;
      // N764 (O-042, ADR 0211): a Selection pick the cash or the strategy's
      // exposure room can't take once the higher-ranked picks are placed is
      // met, not funded, as in paper: its cycle is dropped after this bar and
      // the round lists it. Cycles are placed in rank order, so this is the
      // same greedy cut the paper close makes.
      if (
        c.slot &&
        mode === 'selection' &&
        leg.phase === 'entry' &&
        !closing &&
        c.firstFill === undefined &&
        (checked.code === 'buying_power' || checked.code === 'risk_exposure')
      ) {
        const needed = money(qty.times(ref), o.instrumentId);
        const left =
          failed?.limit !== undefined && failed.value !== undefined
            ? Decimal.max(
                new Decimal(failed.limit).minus(new Decimal(failed.value).minus(needed)),
                0,
              )
            : ZERO;
        c.notFunded = {
          when: 'close',
          needed: needed.toDecimalPlaces(2).toString(),
          left: left.toDecimalPlaces(2).toString(),
        };
        notFundedNow.push(c);
        endLeg(leg, 'skipped', now, 'not_funded', NOT_FUNDED_MESSAGE, detail);
        return false;
      }
      return reject(leg, now, checked.code, RISK_MESSAGES[checked.code], detail);
    }
    return placeOrder(c, leg, qty, direction, closing, now, { limit, stop });
  }

  function applyFill(order: Order, qty: Decimal, price: Decimal, base: Decimal, at: number) {
    const c = order.cycle;
    const sign = order.direction === 'buy' ? 1 : -1;
    const commission =
      perShare.isZero() && minCommission.isZero()
        ? ZERO
        : Decimal.max(qty.times(perShare), minCommission);
    const id = order.instrumentId;
    const slip = money(price.minus(base).abs().times(qty), id);
    const cashBefore = cash;
    {
      // The timeline's average cost: adding to a side averages, reducing keeps
      // it, crossing through zero starts again at this price.
      const before = portfolio.get(id) ?? ZERO;
      const after = before.plus(qty.times(sign));
      const old = avgCost.get(id) ?? ZERO;
      if (after.isZero()) avgCost.delete(id);
      else if (before.isZero() || before.isPositive() !== after.isPositive())
        avgCost.set(id, price);
      else if (after.abs().gt(before.abs()))
        avgCost.set(id, old.times(before.abs()).plus(price.times(qty)).div(after.abs()));
    }
    cash = cash.minus(money(price.times(qty).times(sign), id)).minus(commission);
    const p = position(c, order.instrumentId);
    p.quantity = p.quantity.plus(qty.times(sign));
    p.cash = p.cash.minus(money(price.times(qty).times(sign), id)).minus(commission);
    p.grossCash = p.grossCash.minus(money(base.times(qty).times(sign), id));
    p.commission = p.commission.plus(commission);
    p.slippage = p.slippage.plus(slip);
    portfolio.set(
      order.instrumentId,
      (portfolio.get(order.instrumentId) ?? ZERO).plus(qty.times(sign)),
    );
    commissionTotal = commissionTotal.plus(commission);
    slippageTotal = slippageTotal.plus(slip);
    order.filled = order.filled.plus(qty);
    const leg = order.leg;
    leg.cost = leg.cost.plus(price.times(qty));
    leg.filled = leg.filled.plus(qty);
    leg.fillCount += 1;
    c.firstFill ??= at;
    c.lastFill = at;
    if (leg.phase === 'entry') {
      p.entryQuantity = p.entryQuantity.plus(qty);
      p.entryCost = p.entryCost.plus(price.times(qty));
      c.entryValue = c.entryValue.plus(money(price.times(qty), id));
      if (!c.events.has('entry_partial_fill')) c.events.set('entry_partial_fill', at);
    }
    fills.push({
      time: iso(at),
      cycle: c.no,
      legId: leg.leg.id,
      legLabel: leg.leg.legLabel,
      phase: leg.phase,
      instrumentId: order.instrumentId,
      symbol: symbol(order.instrumentId),
      side: leg.side,
      quantity: qty.toString(),
      price: price.toDecimalPlaces(4).toString(),
      commission: commission.toDecimalPlaces(2).toString(),
      slippage: slip.toDecimalPlaces(2).toString(),
    });
    snapshot(fills[fills.length - 1] as BacktestFill, qty.times(sign), cash.minus(cashBefore));
    if (order.filled.gte(order.quantity)) {
      endLeg(leg, 'filled', at);
      c.legEvents.set(`${leg.leg.id}:filled`, at);
    }
  }

  /** Gross value of the cycles that are selling out on this bar (a rebalance). */
  function closingGrossNow(except?: Cycle): Decimal {
    if (mode === 'none') return ZERO;
    return cycles
      .filter((x) => x.state === 'exiting' && x !== except)
      .reduce((sum, x) => {
        let g = ZERO;
        for (const [id, p] of x.positions) g = g.plus(p.quantity.abs().times(mark(id) ?? ZERO));
        return sum.plus(g);
      }, ZERO);
  }

  /**
   * N458: an opening stock order is settled at its fill price. A dollar-amount
   * leg buys the money's worth at that price (shares = amount ÷ fill price, in
   * the leg's rounding), however far the price moved since the decision; then
   * Maximum order size and Maximum strategy exposure are checked again at the
   * fill price and the order is cut to fit, never past them. What changed is
   * kept on the leg for the execution detail. False when nothing is left to fill.
   */
  function fitAtFill(order: Order, price: Decimal, now: number): boolean {
    const leg = order.leg;
    if (order.closing || leg.phase === 'flatten' || leg.comboChecked) return true;
    const id = order.instrumentId;
    const lotSize = lot(id);
    const unit = money(price, id);
    if (unit.lte(0)) return true;
    const spent = money(leg.cost, id);
    const lots = (amount: Decimal, rounding?: string) => {
      const n = Decimal.max(amount, 0).div(unit).div(lotSize);
      return (rounding === 'up' ? n.ceil() : rounding === 'nearest' ? n.round() : n.floor()).times(
        lotSize,
      );
    };
    const q = leg.leg.quantity;
    const before = order.quantity;
    let target = order.quantity;
    let amount: Decimal | undefined;
    if (q.type === 'notional') {
      amount = new Decimal(q.value);
      target = order.filled.plus(lots(amount.minus(spent), q.rounding));
    }
    let cappedBy: 'max_order_size' | 'max_exposure' | 'buying_power' | undefined;
    let capLimit: string | undefined;
    const cut = (
      most: Decimal,
      by: 'max_order_size' | 'max_exposure' | 'buying_power',
      limit: string,
    ) => {
      const total = order.filled.plus(most);
      if (total.lt(target)) {
        target = total;
        cappedBy = by;
        capLimit = limit;
      }
    };
    if (risk.maxOrderNotional)
      cut(
        lots(new Decimal(risk.maxOrderNotional).minus(spent)),
        'max_order_size',
        risk.maxOrderNotional,
      );
    const filledGross = positionValue().gross.minus(closingGrossNow(order.cycle));
    if (risk.maxStrategyExposure) {
      cut(
        lots(new Decimal(risk.maxStrategyExposure).minus(filledGross)),
        'max_exposure',
        risk.maxStrategyExposure,
      );
    }
    // No leverage at the fill too (N728): what is already held, valued at this
    // bar's closes, plus this order may not pass the strategy's equity.
    const equityAtFill = equityNow();
    cut(
      lots(equityAtFill.minus(filledGross)),
      'buying_power',
      equityAtFill.toDecimalPlaces(2).toString(),
    );
    if (amount || cappedBy) {
      const prior = leg.fitted;
      const by = cappedBy ?? prior?.cappedBy;
      const byLimit = capLimit ?? prior?.capLimit;
      leg.fitted = {
        ...(amount ? { amount: amount.toString() } : {}),
        decisionPrice: (leg.reference ?? order.reference).toDecimalPlaces(4).toString(),
        decisionQuantity: (prior?.decisionQuantity ?? before).toString(),
        fillPrice: (prior?.fillPrice ?? price.toDecimalPlaces(4)).toString(),
        quantity: target.toString(),
        ...(by ? { cappedBy: by } : {}),
        ...(byLimit ? { capLimit: byLimit } : {}),
      };
    }
    if (cappedBy)
      warnings.add(
        'capped_at_fill',
        'Some orders were cut at the fill so they stayed within Maximum order size, Maximum strategy exposure or buying power (no leverage)',
      );
    if (target.eq(before)) return true;
    order.quantity = target;
    leg.quantity = target;
    if (target.gt(order.filled)) return true;
    // Nothing more fits at this price: what filled stands, the rest is not sent.
    if (order.filled.gt(0)) {
      endLeg(leg, 'filled', now);
      leg.cycle.legEvents.set(`${leg.leg.id}:filled`, now);
      return false;
    }
    // N764: a Selection pick that the cash or exposure room can't take at the
    // fill (the open's prices) is met, not funded, as paper labels it at the open.
    const pick = leg.cycle;
    if (
      pick.slot &&
      mode === 'selection' &&
      leg.phase === 'entry' &&
      pick.firstFill === undefined &&
      (cappedBy === 'buying_power' || cappedBy === 'max_exposure')
    ) {
      const needed = money(before.times(price), id);
      const room = capLimit ? new Decimal(capLimit).minus(filledGross) : ZERO;
      pick.notFunded = {
        when: 'open',
        needed: needed.toDecimalPlaces(2).toString(),
        left: Decimal.max(room, 0).toDecimalPlaces(2).toString(),
      };
      endLeg(leg, 'canceled', now, 'not_funded', NOT_FUNDED_MESSAGE, {
        price: price.toDecimalPlaces(4).toString(),
        ...(amount ? { amount: amount.toString() } : {}),
        ...(capLimit ? { limit: capLimit } : {}),
      });
      return false;
    }
    const code = cappedBy ? 'risk_at_fill' : 'zero_quantity_at_fill';
    endLeg(
      leg,
      'canceled',
      now,
      code,
      cappedBy
        ? 'Some orders were canceled because nothing fit within the risk limits at the fill price'
        : 'Some orders were canceled because the dollar amount buys less than one share at the fill price',
      {
        price: price.toDecimalPlaces(4).toString(),
        ...(amount ? { amount: amount.toString() } : {}),
        ...(capLimit ? { limit: capLimit } : {}),
      },
    );
    onLegProblem(leg.cycle, leg, now);
    return false;
  }

  function tryFill(order: Order, now: number) {
    const bar = view.barEndingNow(execKey(order.instrumentId));
    if (!bar || Date.parse(bar.start) < order.activeFrom) return;
    const at = Date.parse(bar.start);
    // Cross-session rule (N325): in a session other than the anchor's, the anchor
    // becomes this session's first price the order sees, its release snapshot.
    const session = nyDate(bar.start);
    if (order.referenceSession !== session) {
      order.reference = bar.open;
      order.referenceAt = at;
      order.referenceSession = session;
      order.referenceSource = 'release_snapshot';
    }
    const first = !order.firstBarSeen;
    order.firstBarSeen = true;
    const leg = order.leg;
    leg.barsWorking += 1;
    const best = order.direction === 'buy' ? bar.low : bar.high;
    if (
      !leg.bestPrice ||
      (order.direction === 'buy' ? best.lt(leg.bestPrice) : best.gt(leg.bestPrice))
    )
      leg.bestPrice = best;
    // A contract fills at its bar's open, standing in for the mid, ± the slippage
    // percent of premium; no collar or volume cap (§11, ADR 0123).
    if (optionsData && isOption(order.instrumentId)) {
      // N664: no trade in the first 30 minutes, no fill today; the order keeps working.
      if (bar.openTraded === false) return;
      let qty = order.quantity.minus(order.filled);
      if (order.closing)
        qty = Decimal.min(qty, position(order.cycle, order.instrumentId).quantity.abs());
      const contract = instruments.get(order.instrumentId)?.option;
      const u = contract ? view.latest(execKey(contract.underlyingId)) : undefined;
      const checked = contract
        ? checkOptionFill({
            price: optionFillPrice(bar.open, order.direction, optionsData.slippagePct),
            direction: order.direction,
            slippagePct: optionsData.slippagePct,
            bar,
            option: contract,
            underlying: u && nyDate(u.start) === nyDate(bar.start) ? u.open : undefined,
          })
        : { price: optionFillPrice(bar.open, order.direction, optionsData.slippagePct) };
      if (checked.problem)
        fillProblems.set(checked.problem, (fillProblems.get(checked.problem) ?? 0) + 1);
      const price = checked.price;
      if (qty.gt(0) && price.gt(0)) applyFill(order, qty, price, bar.open, at);
      return;
    }
    const quote = quoteFill(order, bar, slippageBps);
    if (!quote) {
      if (stopReached(order, bar)) order.stopTriggered = true;
    } else {
      order.stopTriggered = quote.stopTriggered;
      const collar = risk.priceCollarPct ? new Decimal(risk.priceCollarPct) : undefined;
      const marketable = order.type === 'market' || order.type === 'stop';
      const movePct = order.reference.gt(0)
        ? quote.base.minus(order.reference).abs().div(order.reference).times(100)
        : ZERO;
      if (collar && marketable && !order.closing && order.reference.gt(0) && movePct.gt(collar)) {
        endLeg(
          leg,
          'canceled',
          now,
          'collar_cancel',
          'Orders were canceled because the price moved beyond the price collar',
          {
            reference: order.reference.toDecimalPlaces(4).toString(),
            referenceAt: iso(order.referenceAt),
            referenceSource: order.referenceSource,
            price: quote.base.toDecimalPlaces(4).toString(),
            priceAt: iso(at),
            movePct: movePct.toDecimalPlaces(2).toString(),
            limitPct: collar.toString(),
          },
        );
        onLegProblem(order.cycle, leg, now);
        return;
      }
      // Dollar-amount legs and the order-size and exposure limits are settled at
      // the price the order actually fills at, not the decision's close (N458).
      if (!fitAtFill(order, quote.price, now)) return;
      let qty = Decimal.min(order.quantity.minus(order.filled), volumeCap(bar, maxVolumePct));
      if (order.closing) {
        const pos = position(order.cycle, order.instrumentId).quantity;
        qty = Decimal.min(qty, pos.abs());
      }
      if (order.tif === 'fok' && qty.lt(order.quantity)) {
        endLeg(
          leg,
          'canceled',
          now,
          'fok_canceled',
          'Fill-or-kill orders were canceled because they could not fill in full',
        );
        onLegProblem(order.cycle, leg, now);
        return;
      }
      if (qty.lt(order.quantity.minus(order.filled))) {
        warnings.add(
          'volume_cap',
          'Some orders filled over several bars because of the volume cap',
        );
      }
      if (qty.gt(0)) applyFill(order, qty, quote.price, quote.base, at);
    }
    if (leg.status === 'working' && first && (order.tif === 'ioc' || order.tif === 'fok')) {
      endLeg(leg, 'canceled', now, 'ioc_canceled', 'Immediate-or-cancel orders left part unfilled');
      onLegProblem(order.cycle, leg, now);
    }
  }

  // ---------------------------------------------------------------------------
  // Cycles

  const activeCycles = () => cycles.filter((c) => c.state !== 'closed' && c.state !== 'aborted');

  /** N764: Selection picks found met, not funded at their placement this bar. */
  let notFundedNow: Cycle[] = [];
  /**
   * N764 (O-042): a pick met, not funded at the close opens no cycle, as in
   * paper: its cycle is taken out, the later cycles are numbered on without a
   * gap, its round lists it as not funded and its member check says so.
   */
  function dropNotFunded() {
    if (notFundedNow.length === 0) return;
    for (const c of notFundedNow) {
      const i = cycles.indexOf(c);
      if (i < 0) continue;
      cycles.splice(i, 1);
      for (let k = allLegs.length - 1; k >= 0; k -= 1)
        if (allLegs[k]?.cycle === c) allLegs.splice(k, 1);
      const name = symbol(c.slot?.instrumentId ?? '');
      if (c.round) {
        const at = c.round.entered.indexOf(name);
        if (at >= 0) c.round.entered.splice(at, 1);
        (c.round.notFunded ??= []).push(name);
        if (c.slot) groupTracer?.notFunded(c.round.time, c.slot.instrumentId);
      }
      if (c.entryRow) entryConditions.markNotFunded(c.entryRow);
    }
    notFundedNow = [];
    cycles.forEach((c, i) => {
      if (c.no === i + 1) return;
      c.no = i + 1;
      if (c.entryRow?.cycle !== undefined) c.entryRow.cycle = c.no;
    });
  }

  /** What the shared entry decision needs to know about a cycle. */
  const CYCLE_STATUS = {
    entering: 'entry_working',
    open: 'open',
    exiting: 'exit_working',
    closed: 'closed',
    aborted: 'aborted',
  } as const;
  const cycleStateOf = (c: Cycle): CycleState => ({
    status: CYCLE_STATUS[c.state],
    entryTriggeredAt: c.entryTriggeredAt,
    entryBatches: c.entries,
    exitRound: 1,
    skipped: [],
    flattened: false,
    exitTrigger: c.exitTrigger,
  });

  function newCycle(
    now: number,
    triggered: boolean,
    slot?: Slot,
    count = 1,
    group: GroupKey = null,
  ): Cycle {
    const c: Cycle = {
      no: cycles.length + 1,
      def: slot
        ? slotDefinition(def, slot, count)
        : (groups.find((g) => g.key === group)?.definition ?? def),
      ...(slot ? { slot } : {}),
      group,
      state: 'entering',
      events: new Map(),
      legEvents: new Map(),
      entryLegs: [],
      exitLegs: [],
      flattenLegs: [],
      entries: 0,
      positions: new Map(),
      exitTrigger: { prev: false, consecutive: 0, fired: 0 },
      entryValue: ZERO,
    };
    if (triggered) {
      c.entryTriggeredAt = now;
      c.events.set('entry_trigger', now);
    }
    addEntryBatch(c);
    cycles.push(c);
    return c;
  }

  const legState = (c: Cycle, leg: PlannedOrder, phase: PhaseName): LegState => {
    const s: LegState = {
      leg,
      cycle: c,
      phase,
      side: leg.side,
      status: 'waiting',
      quantity: ZERO,
      filled: ZERO,
      cost: ZERO,
      detail: {},
      barsWorking: 0,
      fillCount: 0,
    };
    allLegs.push(s);
    return s;
  };
  const exitLegsFor = (c: Cycle) => legOrderFor(c.def, 'exit').map((l) => legState(c, l, 'exit'));

  function addEntryBatch(c: Cycle) {
    c.entries += 1;
    c.entryLegs.push(...legOrderFor(c.def, 'entry').map((l) => legState(c, l, 'entry')));
  }

  /** Whether a cycle's ATR stop fires on the current close at the stops' bar size (v1.2 item 9, O144). */
  function checkAtrStop(c: Cycle): boolean {
    const rule = atrStopDistance(c.def);
    const instrument = atrStopInstrument(c.def);
    if (!rule || !instrument || !c.atrAtEntry) return false;
    const p = c.positions.get(instrument);
    if (!p || p.entryQuantity.isZero() || p.quantity.isZero()) return false;
    const long = p.quantity.gt(0);
    if (!c.atrStop) {
      const entryPrice = p.entryCost.div(p.entryQuantity);
      c.atrStop = {
        atr: c.atrAtEntry,
        atrMultiple: rule.atrMultiple,
        entryPrice,
        level: atrStopLevel(entryPrice, c.atrAtEntry, rule.atrMultiple, long),
        long,
      };
    }
    const close = closeSinceEntry(c, instrument);
    return close !== undefined && atrStopHit(close, c.atrStop.level, long);
  }

  /** Whether a close has moved beyond the expected move captured at entry (ADR 0053, O144). */
  function checkExpectedMove(c: Cycle): boolean {
    const rule = expectedMoveRuleOf(c.def);
    const instrument = atrStopInstrument(c.def);
    if (!rule || !instrument || !c.moveAtEntry) return false;
    const p = c.positions.get(instrument);
    if (!p || p.entryQuantity.isZero() || p.quantity.isZero()) return false;
    const long = p.quantity.gt(0);
    if (!c.expectedMove) {
      const entryPrice = p.entryCost.div(p.entryQuantity);
      c.expectedMove = {
        movePct: c.moveAtEntry,
        multiple: rule.multiple,
        horizon: rule.horizon,
        side: rule.side,
        entryPrice,
        ...expectedMoveBand(entryPrice, c.moveAtEntry, rule.multiple),
        long,
      };
    }
    const close = closeSinceEntry(c, instrument);
    return close !== undefined && expectedMoveHit(close, c.expectedMove, rule.side, long);
  }

  /**
   * The latest close at the Check Exit bar size, or undefined when its bar
   * ended before Entry filled (N225): a stop never reads a close from before
   * the position existed.
   */
  function closeSinceEntry(c: Cycle, instrument: string): Decimal | undefined {
    const expr = stopCloseExpr(instrument, inputs.adjustment, stopInterval(def));
    const at = view.barEnd(expr, 0);
    if (at === undefined || (c.firstFill !== undefined && at < c.firstFill)) return undefined;
    return evaluateExpr(expr, view);
  }

  /** Whether a close is more than the trailing percent off the best close since entry (ADR 0059, O144). */
  function checkTrailingStop(c: Cycle, now: number): boolean {
    const rule = trailingStopRuleOf(c.def);
    const instrument = atrStopInstrument(c.def);
    if (!rule || !instrument) return false;
    const p = c.positions.get(instrument);
    if (!p || p.entryQuantity.isZero() || p.quantity.isZero()) return false;
    const long = p.quantity.gt(0);
    const close = closeSinceEntry(c, instrument);
    if (close === undefined) return false;
    const entryPrice = p.entryCost.div(p.entryQuantity);
    const start = c.trailPeak ?? entryPrice;
    // The level is from the peak before this close; then the close may raise the peak.
    const level = trailingStopLevel(start, rule.percent, long);
    const hit = trailingStopHit(close, level, long);
    c.trailPeak = trailingPeak(start, close, long);
    c.trail = {
      percent: rule.percent,
      long,
      entryPrice,
      peak: start,
      level,
      close,
      time: now,
      checks: (c.trail?.checks ?? 0) + 1,
      hit,
    };
    return hit;
  }

  /**
   * Each holding's best close since Entry filled, from the entry price, and
   * the close it was checked with, at the Check Exit bar size (N217). The
   * same arithmetic as the trailing stop, so the converted rule exits on the
   * same closes.
   */
  function updatePeaks(c: Cycle, now: number) {
    const opened = c.events.get('entry_partial_fill');
    if (opened !== undefined) c.daysHeld = tradingDaysHeld(opened, now);
    const peaks = (c.peaks ??= new Map());
    for (const [id, p] of c.positions) {
      if (p.entryQuantity.isZero() || p.quantity.isZero()) continue;
      const expr = stopCloseExpr(id, inputs.adjustment, stopInterval(def));
      const close = evaluateExpr(expr, view);
      const at = view.barEnd(expr, 0);
      if (close === undefined || at === undefined) continue;
      // A close from before Entry filled says nothing about this holding (N225): with
      // hourly Entry and daily closes, the previous day's close would otherwise count.
      if (c.firstFill !== undefined && at < c.firstFill) continue;
      const start = peaks.get(id)?.peak ?? p.entryCost.div(p.entryQuantity);
      peaks.set(id, { peak: trailingPeak(start, close, p.quantity.gt(0)), close, at });
    }
  }

  /** Fixes the ATRs and expected moves Exit when reads, where not yet known (N221). */
  function fixAtEntry(c: Cycle) {
    if (holding.atrPeriods.length === 0 && holding.moveHorizons.length === 0) return;
    for (const id of new Set(c.def.entry.orders.map((o) => o.instrumentId))) {
      const atrs = (c.atrsAtEntry ??= new Map()).get(id) ?? {};
      for (const period of holding.atrPeriods)
        if (!atrs[period]) {
          const atr = evaluateExpr(atrExpr(id, period, inputs.adjustment), view);
          if (atr) atrs[period] = atr;
        }
      c.atrsAtEntry.set(id, atrs);
      const moves = (c.movesAtEntry ??= new Map()).get(id) ?? {};
      for (const h of holding.moveHorizons)
        if (!moves[h]) {
          const move = evaluateExpr(expectedMoveExpr(id, h), view);
          if (move && move.gt(0)) moves[h] = move;
        }
      c.movesAtEntry.set(id, moves);
    }
  }

  /**
   * Flatten at session end (N256): after Exit when on the session's last bar,
   * whatever the cycle still holds closes at that bar's close (with the run's
   * slippage), unconditionally. Orders still working would trade after the
   * close, so they are canceled first. The cycle closes with exit reason
   * "Session end"; re-entry follows the strategy's setting from the next session.
   */
  function closeAtSessionEnd(
    c: Cycle,
    now: number,
    reason: 'session_end' | 'strategy_trailing_stop' = 'session_end',
  ) {
    const stop = reason === 'strategy_trailing_stop';
    // The trailing stop also keeps a cycle with nothing filled yet from opening (N290).
    if (flat(c) && !(stop && c.state === 'entering')) return;
    for (const l of [...c.entryLegs, ...c.exitLegs, ...c.flattenLegs]) {
      if (l.status === 'working')
        endLeg(
          l,
          'canceled',
          now,
          stop ? 'strategy_trailing_stop_canceled' : 'session_end_canceled',
          stop
            ? 'Orders still working when the trailing stop fired were canceled'
            : 'Orders still working at a session end were canceled when the position was flattened',
        );
      else if (l.status === 'waiting') endLeg(l, 'canceled', now);
    }
    if (flat(c)) {
      settle(c, now);
      return;
    }
    let closed = false;
    for (const [id, p] of c.positions) {
      if (p.quantity.isZero()) continue;
      const close = view.latest(execKey(id))?.close;
      if (!close) continue;
      closeAtBar(c, id, p.quantity, close, now, reason);
      closed = true;
    }
    if (!closed) return;
    if (stop)
      warnings.add(
        'strategy_trailing_stop',
        `The trailing stop closed every position at the bar’s close when the strategy fell more than ${risk.trailingStopPct ?? ''}% of the money in its positions below its best since entry`,
      );
    else
      warnings.add(
        'session_end',
        'Positions still open at a session end were closed at the last bar’s close (Flatten at session end)',
      );
    c.state = 'exiting';
    c.exitReason = reason;
    if (!c.legEvents.has('exit:trigger')) c.legEvents.set('exit:trigger', now);
    settle(c, now);
  }

  /** Closes a holding at the close of the bar that just ended, with the run's slippage. Returns the price. */
  function closeAtBar(
    c: Cycle,
    id: string,
    held: Decimal,
    close: Decimal,
    now: number,
    reason: 'session_end' | 'strategy_trailing_stop' | 'bars_stopped',
  ): Decimal {
    const [legId, legLabel] = {
      session_end: [`session-end-${id}`, `Close ${symbol(id)} at session end`],
      strategy_trailing_stop: [`trailing-stop-${id}`, `Close ${symbol(id)}: trailing stop`],
      bars_stopped: [`bars-stopped-${id}`, `Close ${symbol(id)}: its bars stop`],
    }[reason] as [string, string];
    const long = held.gt(0);
    const quantity = held.abs();
    const side: OrderSide = long ? 'sell' : 'buy_to_cover';
    const leg: LegState = {
      cycle: c,
      detail: {},
      barsWorking: 0,
      fillCount: 0,
      decidedAt: now,
      leg: {
        id: legId,
        legLabel,
        instrumentId: id,
        accountId: '',
        side,
        quantity: { type: 'units', value: quantity.toString(), rounding: 'down' },
        orderType: 'market',
        timeInForce: 'day',
        timing: { mode: 'immediate' },
      },
      phase: 'flatten',
      side,
      status: 'working',
      quantity,
      filled: ZERO,
      cost: ZERO,
      reference: close,
      submittedAt: now,
      reason,
    };
    const order: Order = {
      id: ++orderSeq,
      cycle: c,
      leg,
      instrumentId: id,
      direction: long ? 'sell' : 'buy',
      type: 'market',
      stopTriggered: false,
      tif: 'day',
      quantity,
      filled: ZERO,
      reference: close,
      referenceAt: now,
      referenceSession: nyDate(iso(now)),
      referenceSource: 'decision',
      activeFrom: now,
      firstBarSeen: true,
      closing: true,
    };
    leg.order = order;
    c.flattenLegs.push(leg);
    allLegs.push(leg);
    orders.push(order);
    submitted += 1;
    const price = close.plus(close.times(slippageBps.div(10_000)).times(long ? -1 : 1));
    applyFill(order, quantity, price, close, now);
    return price;
  }

  /**
   * The bars after which an instrument has none for more than 20 sessions, or none for the rest of
   * the run: the end of each such bar, with the day of the next one (null when none comes). Read
   * only for instruments the run holds, once each.
   */
  function stopsOf(id: string): ReadonlyMap<number, string | null> {
    const known = barStops.get(id);
    if (known) return known;
    const out = new Map<number, string | null>();
    const bars = series.get(execKey(id)) ?? [];
    const lastStep = steps.at(-1);
    const lastDay = lastStep === undefined ? undefined : nyDate(iso(lastStep - 1));
    bars.forEach((bar, i) => {
      const next = bars[i + 1];
      const until = next ? nyDate(next.start) : lastDay;
      if (until !== undefined && isLongGap(nyDate(bar.start), until))
        out.set(Date.parse(bar.end), next ? until : null);
    });
    barStops.set(id, out);
    return out;
  }

  /**
   * A held stock whose bars stop (a takeover, a failure, a long halt or a reused ticker; ADR 0217)
   * closes at its last price, at the end of its last bar. Its orders are canceled too: a ticker is
   * reused, so the next price there is may be another company's. The rest of the cycle goes on.
   */
  function closeStoppedBars(c: Cycle, now: number) {
    const legs = [...c.entryLegs, ...c.exitLegs, ...c.flattenLegs];
    const ids = new Set([...c.positions.keys(), ...legs.map((l) => l.leg.instrumentId)]);
    for (const id of ids) {
      if (isOption(id) || watchOnly.has(id)) continue;
      const next = stopsOf(id).get(now);
      if (next === undefined) continue;
      const p = c.positions.get(id);
      const held = !!p && !p.quantity.isZero();
      const pending = legs.filter(
        (l) =>
          l.leg.instrumentId === id &&
          (l.status === 'working' || (l.status === 'waiting' && l.phase === 'entry')),
      );
      for (const l of pending) {
        endLeg(
          l,
          'canceled',
          now,
          'bars_stopped_canceled',
          'Orders on a stock whose bars stop were canceled',
        );
        if (l.phase === 'entry') onLegProblem(c, l, now);
      }
      if (held) {
        const close = view.latest(execKey(id))?.close;
        if (!close) continue;
        const quantity = p.quantity;
        const fill = closeAtBar(c, id, quantity, close, now, 'bars_stopped');
        stoppedPositions.push({
          symbol: symbol(id),
          lastDay: nyDate(iso(now - 1)),
          nextDay: next,
          quantity: quantity.toString(),
          price: fill.toDecimalPlaces(4).toString(),
          value: money(quantity.times(fill), id).toDecimalPlaces(2).toString(),
        });
        if (flat(c)) {
          c.state = 'exiting';
          c.exitReason = 'bars_stopped';
          if (!c.legEvents.has('exit:trigger')) c.legEvents.set('exit:trigger', now);
        }
      }
      if (held || pending.length > 0) settle(c, now);
    }
  }

  /** The contracts a cycle holds, with the premium paid and their close now (§8.4). */
  function optionHoldings(c: Cycle) {
    const out: {
      expiry: string;
      premiumPaid: Decimal;
      close: Decimal | undefined;
      right?: 'call' | 'put';
      strike?: string;
      quantity?: Decimal;
    }[] = [];
    for (const [id, p] of c.positions) {
      const o = instruments.get(id)?.option;
      if (!o || p.quantity.isZero() || p.entryQuantity.isZero()) continue;
      out.push({
        expiry: o.expiry,
        premiumPaid: p.entryCost.div(p.entryQuantity),
        close: mark(id),
        right: o.right,
        strike: o.strike,
        quantity: p.quantity,
      });
    }
    // A single long contract keeps Phase O1's premium target; a combo is read whole (§8.4).
    const combo = out.length > 1 || out.some((h) => h.quantity?.lt(0));
    return combo
      ? out
      : out.map(({ expiry, premiumPaid, close }) => ({ expiry, premiumPaid, close }));
  }

  /**
   * §8.3 in a back test: on a contract's expiry day, from 15:00, the cycle
   * closes it at the day's close less the slippage; without a trade that day
   * it settles at its intrinsic value on the underlying's close (0 is
   * "Expired worthless", more is "Exercised", settled in cash at that value).
   */
  function closeExpiring(c: Cycle, now: number) {
    const day = nyDate(iso(now - 1));
    const session = regularSession(day);
    if (!session || now < Date.parse(session.close) - 60 * 60_000) return;
    let reason: 'closed_before_expiry' | 'expired_worthless' | 'exercised' | undefined;
    for (const [id, p] of c.positions) {
      const o = instruments.get(id)?.option;
      if (!o || o.expiry !== day || p.quantity.isZero()) continue;
      for (const l of [...c.entryLegs, ...c.exitLegs, ...c.flattenLegs])
        if (l.status === 'working' && l.leg.instrumentId === id)
          endLeg(
            l,
            'canceled',
            now,
            'expiry_canceled',
            'Options orders still working on expiry day were canceled when the contract was closed',
          );
      const bar = view.latest(execKey(id));
      const tradedToday = bar !== undefined && nyDate(bar.start) === day;
      const underlying = mark(o.underlyingId);
      let price: Decimal;
      let base: Decimal;
      let why: NonNullable<typeof reason>;
      if (tradedToday) {
        base = bar.close;
        price = optionFillPrice(
          bar.close,
          p.quantity.gt(0) ? 'sell' : 'buy',
          optionsData?.slippagePct ?? '0',
        );
        why = 'closed_before_expiry';
      } else {
        base = underlying ? intrinsicValue(o, underlying) : ZERO;
        price = base;
        why = base.gt(0) ? 'exercised' : 'expired_worthless';
      }
      const long = p.quantity.gt(0);
      const quantity = p.quantity.abs();
      const side: OrderSide = long ? 'sell' : 'buy_to_cover';
      const leg: LegState = {
        cycle: c,
        detail: {},
        barsWorking: 0,
        fillCount: 0,
        decidedAt: now,
        leg: {
          id: `expiry-${id}`,
          legLabel: `Close ${symbol(id)} on expiry day`,
          instrumentId: id,
          accountId: '',
          side,
          quantity: { type: 'units', value: quantity.toString(), rounding: 'down' },
          orderType: 'market',
          timeInForce: 'day',
          timing: { mode: 'immediate' },
        },
        phase: 'flatten',
        side,
        status: 'working',
        quantity,
        filled: ZERO,
        cost: ZERO,
        reference: base,
        submittedAt: now,
        reason: why,
      };
      const order: Order = {
        id: ++orderSeq,
        cycle: c,
        leg,
        instrumentId: id,
        direction: long ? 'sell' : 'buy',
        type: 'market',
        stopTriggered: false,
        tif: 'day',
        quantity,
        filled: ZERO,
        reference: base,
        referenceAt: now,
        referenceSession: day,
        referenceSource: 'decision',
        activeFrom: now,
        firstBarSeen: true,
        closing: true,
      };
      leg.order = order;
      c.flattenLegs.push(leg);
      allLegs.push(leg);
      orders.push(order);
      submitted += 1;
      applyFill(order, quantity, price, base, now);
      // Closing beats a settlement in the reason when a cycle holds several contracts.
      reason = reason === 'closed_before_expiry' ? reason : why;
    }
    if (!reason) return;
    warnings.add(
      `options_${reason}`,
      reason === 'closed_before_expiry'
        ? 'Options still held on their expiry day were closed at that day’s close'
        : reason === 'expired_worthless'
          ? 'Options that did not trade on their expiry day and were out of the money expired worthless'
          : 'Options in the money on their expiry day were settled at their value on the underlying’s close',
    );
    c.state = 'exiting';
    c.exitReason = reason;
    if (!c.legEvents.has('exit:trigger')) c.legEvents.set('exit:trigger', now);
    settle(c, now);
  }

  /**
   * Phase O3, the roll rule: the cycle's contracts close at this bar's close
   * (less the slippage), and the Entry's options legs are placed again, picking
   * later contracts from their rules on this date. Shares stay held. With no
   * contract to roll into, the cycle ends as closed before expiry.
   */
  function rollOptions(c: Cycle, now: number) {
    const rule = c.def.exit.rules?.find((r) => r.kind === 'optionRoll');
    if (!rule || rule.kind !== 'optionRoll') return;
    let rolled = false;
    for (const [id, p] of c.positions) {
      const o = instruments.get(id)?.option;
      if (!o || p.quantity.isZero()) continue;
      const base = mark(id);
      if (!base) continue;
      for (const l of [...c.entryLegs, ...c.exitLegs, ...c.flattenLegs])
        if (l.status === 'working' && l.leg.instrumentId === id)
          endLeg(
            l,
            'canceled',
            now,
            'rolled',
            'Options orders still working were canceled when the contract was rolled',
          );
      const long = p.quantity.gt(0);
      const quantity = p.quantity.abs();
      const side: OrderSide = long ? 'sell' : 'buy_to_cover';
      const price = optionFillPrice(base, long ? 'sell' : 'buy', optionsData?.slippagePct ?? '0');
      const leg: LegState = {
        cycle: c,
        detail: {},
        barsWorking: 0,
        fillCount: 0,
        decidedAt: now,
        leg: {
          id: `roll-${c.rolls ?? 0}-${id}`,
          legLabel: `Roll ${symbol(id)}`,
          instrumentId: id,
          accountId: '',
          side,
          quantity: { type: 'units', value: quantity.toString(), rounding: 'down' },
          orderType: 'market',
          timeInForce: 'day',
          timing: { mode: 'immediate' },
        },
        phase: 'flatten',
        side,
        status: 'working',
        quantity,
        filled: ZERO,
        cost: ZERO,
        reference: base,
        submittedAt: now,
        reason: 'rolled',
      };
      const order: Order = {
        id: ++orderSeq,
        cycle: c,
        leg,
        instrumentId: id,
        direction: long ? 'sell' : 'buy',
        type: 'market',
        stopTriggered: false,
        tif: 'day',
        quantity,
        filled: ZERO,
        reference: base,
        referenceAt: now,
        referenceSession: nyDate(iso(now - 1)),
        referenceSource: 'decision',
        activeFrom: now,
        firstBarSeen: true,
        closing: true,
      };
      leg.order = order;
      c.flattenLegs.push(leg);
      allLegs.push(leg);
      orders.push(order);
      submitted += 1;
      applyFill(order, quantity, price, base, now);
      rolled = true;
    }
    if (!rolled) return;
    c.rolls = (c.rolls ?? 0) + 1;
    c.combos?.clear();
    // The Entry's options legs go again, each picking from its rule on this date.
    const again = legOrderFor(c.def, 'entry')
      .filter((l) => isOptionLeg(l))
      .map((l) => legState(c, l, 'entry'));
    c.entryLegs.push(...again);
    for (const l of again) submitLeg(c, l, now);
    warnings.add(
      'options_rolled',
      `Options were rolled at ${rule.days} days to expiry: closed at that day’s close and opened again from the Entry’s rules`,
    );
    if (again.every((l) => TERMINAL.includes(l.status) && l.filled.isZero()) && flat(c)) {
      c.state = 'exiting';
      c.exitReason = 'option_dte';
      if (!c.legEvents.has('exit:trigger')) c.legEvents.set('exit:trigger', now);
    }
    settle(c, now);
  }

  /** Starts a cycle's Exit now, for a reason other than its Exit condition. */
  function forceExit(
    c: Cycle,
    now: number,
    reason:
      | 'rebalance'
      | 'time_stop'
      | 'atr_stop'
      | 'expected_move'
      | 'trailing_stop'
      | 'option_target'
      | 'option_dte',
  ) {
    c.state = 'exiting';
    c.exitReason = reason;
    c.legEvents.set('exit:trigger', now);
    if (c.exitLegs.length === 0) c.exitLegs = exitLegsFor(c);
  }

  // Selection groups and per-leg conditions (v1.2 items 1, 2): the log of each evaluation.
  const selectionRounds: SelectionRound[] = [];
  let roundsDropped = 0;
  let lastPeriod: string | undefined;
  let lastExitPeriod: string | undefined;
  let entryEvaluations = 0;
  const template = def.entry.orders[0];
  const excludedNoValue = new Set<string>();

  function timingDue(c: Cycle, s: LegState, triggeredAt: number | undefined, now: number): boolean {
    const t = s.leg.timing;
    const needsTrigger = t.mode === 'immediate' || !c.def.execution.timingOnly;
    if (needsTrigger && triggeredAt === undefined) return false;
    if (t.mode === 'immediate') return true;
    if (t.mode === 'exact') return now >= Date.parse(t.at);
    const ref =
      t.reference.kind === 'phase'
        ? c.events.get(t.reference.event)
        : c.legEvents.get(`${t.reference.legId}:${t.reference.event}`);
    return ref !== undefined && now >= ref + relativeDelaySeconds(t) * 1000;
  }

  function scheduleLegs(c: Cycle, legs: LegState[], triggeredAt: number | undefined, now: number) {
    let prev: LegState | undefined;
    for (const s of legs) {
      const blockedByPrev =
        prev !== undefined &&
        ((ex.multiLegPolicy === 'after_prior_fill' && prev.status !== 'filled') ||
          (ex.multiLegPolicy === 'sequential' && prev.status === 'waiting'));
      if (s.status === 'waiting' && !blockedByPrev && timingDue(c, s, triggeredAt, now)) {
        // submitLeg changes the status, which TypeScript narrowed to 'waiting' above.
        const placed = submitLeg(c, s, now);
        const after = s.status as LegStatus;
        if (!placed && TERMINAL.includes(after) && after !== 'skipped') onLegProblem(c, s, now);
      }
      prev = s;
    }
  }

  const flat = (c: Cycle) => [...c.positions.values()].every((p) => p.quantity.isZero());

  /** Moves a cycle forward once its legs settle (§6.9). */
  function settle(c: Cycle, now: number) {
    if (
      c.state === 'entering' ||
      (c.state === 'open' && c.entryLegs.some((l) => !TERMINAL.includes(l.status)))
    ) {
      const started = c.entryLegs.filter((l) => l.status !== 'waiting');
      const done = c.entryLegs.every((l) => TERMINAL.includes(l.status));
      const anyFill = c.entryLegs.some((l) => l.filled.gt(0));
      if (c.state === 'entering') {
        if (done && !anyFill) {
          c.state = 'aborted';
          onCycleEnded(c);
          return;
        }
        const milestone = ex.entryMilestone === 'partial_fill' ? anyFill : done && anyFill;
        if (milestone) {
          c.state = 'open';
          c.events.set('position_opened', c.lastFill ?? now);
          if (
            c.entryLegs.some(
              (l) => l.status === 'partial' || l.status === 'failed' || l.status === 'canceled',
            )
          ) {
            warnings.add(
              'entry_incomplete',
              'Some cycles opened with part of the Entry plan unfilled',
            );
          }
        }
      }
      if (
        done &&
        anyFill &&
        !c.events.has('entry_full_fill') &&
        c.entryLegs.every((l) => l.status === 'filled')
      ) {
        c.events.set('entry_full_fill', c.lastFill ?? now);
      }
      if (started.length === 0) return;
    }
    if (c.state === 'exiting' || c.state === 'open') {
      const exitDone =
        c.exitLegs.length > 0 && c.exitLegs.every((l) => TERMINAL.includes(l.status));
      const flattenDone = c.flattenLegs.every((l) => TERMINAL.includes(l.status));
      const entryDone = c.entryLegs.every((l) => TERMINAL.includes(l.status));
      if (flat(c) && entryDone && flattenDone && (exitDone || c.flattenLegs.length > 0)) {
        c.state = 'closed';
        onCycleEnded(c);
        return;
      }
      if (c.state === 'exiting' && exitDone && flattenDone) {
        // Something is still held: watch the Exit conditions again.
        warnings.add(
          'exit_incomplete',
          'Some cycles still held positions after their Exit legs finished',
        );
        c.state = 'open';
        c.exitLegs = exitLegsFor(c);
        c.exitTrigger = { prev: false, consecutive: 0, fired: 0 };
      }
    }
    if (
      c.state === 'entering' &&
      c.flattenLegs.length > 0 &&
      flat(c) &&
      c.flattenLegs.every((l) => TERMINAL.includes(l.status))
    ) {
      c.state = 'closed';
      onCycleEnded(c);
    }
  }

  /** A cycle closed or was aborted: its group's Entry trigger re-arms (ADR 0049). */
  function onCycleEnded(c: Cycle) {
    if (!c.slot) rearmEntryTrigger(groupOf(c).entry.entryTrigger);
  }

  /** Ranked by `ml.score`: the pick's score provenance for the cycle card (ML brief v1 §10). */
  function mlPick(
    ranking: { metric: string; params: Record<string, number | string> } | undefined,
    instrumentId: string,
  ): { ml?: string } {
    const key = ranking ? mlModelKey(ranking) : undefined;
    const p = key ? view.ml(instrumentId, key, 0) : undefined;
    return key && p ? { ml: mlProvenance(key, p.prediction) } : {};
  }

  /** The group's members on the day of `now`: all of them unless membership is point in time. */
  function membersOnDay(now: number): readonly string[] {
    if (!memberSpans) return members;
    const day = nyDate(iso(now));
    return members.filter((id) => memberSpans.get(id)?.some((s) => spanCovers(s, day)) === true);
  }

  /** One evaluation of a Selection group or per-leg conditions (v1.2 items 1, 2). */
  function selectSlots(now: number, period: string) {
    if (mode === 'none') return;
    const halted = dailyHalt || drawdownHalt || trailHalt;
    let candidates: Slot[] = [];
    let count = 1;
    const round: SelectionRound = { time: iso(now), period, rows: [], entered: [], exited: [] };
    let inGroup: Slot[] | undefined;
    let pickOf: ((instrumentId: string) => CyclePick) | undefined;
    /** N728: each selected member's recorded Entry check this round. */
    const memberRows = new Map<string, ConditionBar>();
    if (mode === 'selection' && selection && template) {
      // Quintiles across the group that day (N441): one pass over every member, before the filter.
      const today = membersOnDay(now);
      const sview = groupStandingsView(def, today, view);
      const ranking = rankUniverse(selection, today, sview, symbol);
      // Why each new pick was picked: its filter, ranking and Enter when (N219).
      pickOf = (instrumentId) => {
        const r = withContext(sview, instrumentId);
        const row = ranking.rows.find((x) => x.instrumentId === instrumentId);
        const filter = selection.preFilter;
        return {
          time: iso(now),
          instrumentId,
          symbol: symbol(instrumentId),
          members: ranking.rows.length,
          passed: ranking.rows.filter((x) => x.filter === true).length,
          ranked: ranking.rows.filter((x) => x.rank !== null).length,
          count: ranking.count,
          rank: row?.rank ?? null,
          value: row?.value ?? null,
          ...mlPick(selection.ranking, instrumentId),
          ...(filter && hasComparisons(filter)
            ? { filter: conditionChecks(filter, r, iso(now)) }
            : {}),
          ...(perCandidateEntry
            ? { enterWhen: conditionChecks(def.entry.condition, r, iso(now)) }
            : {}),
        };
      };
      count = ranking.count;
      if (perCandidateEntry) {
        // Enter when reads "this stock": checked for each selected member (ADR 0073),
        // and recorded member by member with the member bound (N728), so the
        // rollup counts what the entry decision actually read.
        const t = iso(now);
        const passes = new Set<string>();
        for (const id of ranking.selected) {
          const row = entryConditions.recordMember(t, withContext(sview, id), id);
          memberRows.set(id, row);
          groupTracer?.check(t, id, row);
          if (row.truth === true) passes.add(id);
        }
        round.rows = ranking.rows.map((r) => [
          r.symbol,
          r.value,
          r.filter,
          r.rank,
          r.selected && passes.has(r.instrumentId),
          r.excluded,
        ]);
        inGroup = ranking.selected.map((instrumentId) => ({ legId: template.id, instrumentId }));
        candidates = inGroup.filter((c) => passes.has(c.instrumentId));
      } else {
        // An Enter when on named instruments gates the whole selection (a regime filter).
        const gate = hasComparisons(def.entry.condition)
          ? evaluateCondition(def.entry.condition, sview)
          : true;
        if (hasComparisons(def.entry.condition)) {
          const row = entryConditions.record(iso(now), sview);
          if (gate === true) entryConditions.markFired(row, 'fired');
        }
        round.gate = gate ?? null;
        round.rows = ranking.rows.map((r) => [
          r.symbol,
          r.value,
          r.filter,
          r.rank,
          r.selected && gate === true,
          r.excluded,
        ]);
        if (gate === true)
          candidates = ranking.selected.map((instrumentId) => ({
            legId: template.id,
            instrumentId,
          }));
      }
      for (const r of ranking.rows)
        if (r.excluded === 'no_value') excludedNoValue.add(r.instrumentId);
    } else {
      const legs = selectLegs(def, view, symbol);
      round.rows = legs.rows.map((r) => [r.symbol, r.value, r.passed, null, r.selected, null]);
      candidates = legs.selected;
      if (hasComparisons(def.entry.condition)) entryConditions.record(iso(now), view);
    }
    const held = activeCycles()
      .filter((c) => c.slot)
      .map((c) => ({ key: slotKey(c.slot as Slot), id: String(c.no), open: c.state === 'open' }));
    const plan = planSlots({
      mode,
      scheduled: calendar,
      candidates,
      held,
      halted,
      keepHoldings: selection?.keepHoldings === true,
      ...(inGroup ? { inGroup } : {}),
    });
    for (const id of plan.exit) {
      const c = cycles[Number(id) - 1];
      if (!c) continue;
      forceExit(c, now, 'rebalance');
      round.exited.push(symbol(c.slot?.instrumentId ?? ''));
    }
    for (const slot of plan.enter) {
      const opened = newCycle(now, true, slot, count);
      if (pickOf) opened.pick = pickOf(slot.instrumentId);
      round.entered.push(symbol(slot.instrumentId));
      opened.round = round;
      groupTracer?.enter(round.time, slot.instrumentId);
      // N728: the member's own check fired and opened this cycle.
      const row = memberRows.get(slot.instrumentId);
      if (row && !halted) {
        row.cycle = opened.no;
        entryConditions.markFired(row, 'fired');
        opened.entryRow = row;
      }
    }
    // True for a member that wasn't entered: new entries halted, or already held.
    const heldIds = new Set(held.map((h) => h.key));
    for (const [id, row] of memberRows) {
      if (row.truth !== true || row.outcome !== undefined) continue;
      if (halted)
        entryConditions.markFired(
          row,
          dailyHalt ? 'daily_loss' : drawdownHalt ? 'drawdown' : 'trailing_stop',
        );
      else if (template && heldIds.has(slotKey({ legId: template.id, instrumentId: id })))
        entryConditions.markFired(row, 'cycle_open');
    }
    if (halted && candidates.length > 0) round.halted = true;
    // Keep scheduled evaluations and the ones that traded; daily no-change rounds are many.
    const keep =
      calendar ||
      selectionRounds.length === 0 ||
      round.entered.length > 0 ||
      round.exited.length > 0;
    if (!keep) return;
    if (selectionRounds.length >= MAX_SELECTION_ROUNDS) roundsDropped += 1;
    else selectionRounds.push(round);
  }

  // ---------------------------------------------------------------------------
  // The clock

  let stepNo = 0;
  for (const now of steps) {
    onProgress?.(++stepNo, steps.length);
    view.advance(now);

    // 1. Fills on the bars that just closed.
    for (const order of working()) tryFill(order, now);

    // 2. Borrow at each close, then valuation and halts.
    const day = nyDate(iso(now));
    const session = regularSession(day);
    if (day !== currentDay) {
      currentDay = day;
      const last = equity.at(-1);
      dayStartEquity = last ? new Decimal(last.equity) : initial;
      dailyHalt = false;
    }
    if (session && Date.parse(session.close) === now && borrowRate.gt(0)) {
      for (const c of cycles) {
        for (const [id, p] of c.positions) {
          const px = mark(id);
          if (!px || p.quantity.gte(0)) continue;
          const cost = p.quantity.abs().times(px).times(borrowRate);
          p.borrow = p.borrow.plus(cost);
          p.cash = p.cash.minus(cost);
          cash = cash.minus(cost);
          carry = carry.minus(cost);
          borrowTotal = borrowTotal.plus(cost);
        }
      }
    }
    const eq = equityNow();
    if (risk.dailyLossLimit && !dailyHalt && dayStartEquity.minus(eq).gte(risk.dailyLossLimit)) {
      dailyHalt = true;
      warnings.add(
        'daily_loss_halt',
        'The daily loss limit stopped new entries for the rest of the day',
      );
    }
    if (eq.gt(peak)) peak = eq;
    if (
      risk.maxDrawdownPct &&
      !drawdownHalt &&
      peak.minus(eq).div(peak).times(100).gte(risk.maxDrawdownPct)
    ) {
      drawdownHalt = true;
      warnings.add(
        'drawdown_halt',
        'The maximum drawdown stopped new entries for the rest of the test',
      );
    }
    // The strategy trailing stop (N290, ADR 0099), shared with paper: on the
    // whole strategy; when it fires, every cycle closes at this bar's close.
    const stepTrail = stepStrategyTrail({
      limitPct: risk.trailingStopPct,
      state: trail,
      equity: eq,
      gross: positionValue().gross,
      holding: cycles.some((c) => !flat(c)),
      now,
    });
    trailHalt = stepTrail.fired;
    if (stepTrail.fired)
      for (const c of activeCycles()) closeAtSessionEnd(c, now, 'strategy_trailing_stop');
    // Closed at once, so tracking starts afresh with the next position.
    trail = stepTrail.fired ? undefined : stepTrail.state;

    // 3. Expiry and leg timeouts, then settle every cycle.
    for (const order of working()) {
      const sessionOf = regularSession(nyDate(iso(order.activeFrom)));
      if (order.tif === 'day' && sessionOf && now >= Date.parse(sessionOf.close)) {
        endLeg(
          order.leg,
          'canceled',
          now,
          'day_expired',
          'Day orders expired unfilled at the close',
        );
        onLegProblem(order.cycle, order.leg, now);
        continue;
      }
      const phase = order.leg.phase;
      const multiLeg = phase !== 'flatten' && order.cycle.def[phase].orders.length > 1;
      if (multiLeg && now - order.activeFrom > ex.legTimeoutSec * 1000) {
        endLeg(
          order.leg,
          'canceled',
          now,
          'leg_timeout',
          'Legs were canceled after the leg timeout',
          { timeoutSec: String(ex.legTimeoutSec) },
        );
        onLegProblem(order.cycle, order.leg, now);
      }
    }
    for (const c of activeCycles()) settle(c, now);

    // 4. Conditions on closed bars, then due legs.
    // A step counts as stale when any instrument has a bar and any rule series is
    // stale. The series check doesn't depend on the instrument, so it runs once
    // per step, not once per member (members x series made S&P 500 runs take
    // minutes; ADR 0081).
    if (
      [...usedInstruments].some((id) => view.latest(execKey(id))) &&
      allSeries.some((e) => view.isStale(e))
    ) {
      staleSteps += 1;
    }
    // The schedule gates Entry and re-selection; Exit rules run on every bar (v1.2 item 4).
    const period = scheduledPeriod(schedule, now, lastPeriod, now, scheduleOptions);
    const evaluateEntry = period !== undefined;
    if (evaluateEntry) lastPeriod = period;
    if (evaluateEntry) entryEvaluations += 1;

    if (mode === 'none') {
      // The one entry decision (ADR 0049), shared with the paper runtime: the
      // Entry trigger, then a timed Entry leg that may open a cycle by itself.
      for (const g of groups) {
        const gdef = g.definition;
        const entryRow = evaluateEntry ? g.entryRec.record(iso(now), view) : undefined;
        const entryTruth = entryRow ? (entryRow.truth ?? undefined) : undefined;
        if (entryRow && entryTruth === undefined && g.key === null) unknownEntrySteps += 1;
        const before = { ...g.entry.entryTrigger };
        const active = activeCycles();
        const halted = dailyHalt || drawdownHalt || trailHalt;
        const planned = planEntry({
          definition: gdef,
          state: g.entry,
          active: active.map((c) => ({ id: String(c.no), cycle: cycleStateOf(c) })),
          now,
          entryTruth: entryRow ? { truth: entryTruth } : undefined,
          halted,
          severalGroups: groups.length > 1,
        });
        g.entry = planned.state;
        const d = planned.decision;
        const target =
          d.kind === 'add_batch' || d.kind === 'trigger_cycle'
            ? cycles[Number(d.cycleId) - 1]
            : undefined;
        const opened =
          d.kind === 'new_cycle' ? newCycle(now, d.triggered, undefined, 1, g.key) : target;
        if (d.kind === 'add_batch' && target) addEntryBatch(target);
        else if (d.kind === 'trigger_cycle' && target) {
          target.entryTriggeredAt = now;
          target.events.set('entry_trigger', now);
        }
        if (!entryRow) continue;
        // The cycle this firing opened, added to or triggered (N166).
        const fireOpens = !(d.kind === 'none' || (d.kind === 'new_cycle' && !d.triggered));
        if (planned.fired && !halted && fireOpens && opened) entryRow.cycle = opened.no;
        if (planned.fired && dailyHalt) g.entryRec.markFired(entryRow, 'daily_loss');
        else if (planned.fired && drawdownHalt) g.entryRec.markFired(entryRow, 'drawdown');
        else if (planned.fired && trailHalt) g.entryRec.markFired(entryRow, 'trailing_stop');
        else if (planned.fired)
          g.entryRec.markFired(
            entryRow,
            d.kind === 'none' || (d.kind === 'new_cycle' && !d.triggered) ? 'cycle_open' : 'fired',
          );
        else if (entryTruth === true)
          entryRow.outcome = whyNotFired(before, g.entry.entryTrigger, now, gdef.entry.trigger);
      }
    } else if (evaluateEntry) {
      selectSlots(now, period);
    }

    // Check Exit gates the Exit condition and exit rules (ADR 0073); without
    // one they run on every bar, as before.
    let evaluateExit = true;
    if (exitSchedule) {
      const p = scheduledPeriod(exitSchedule, now, lastExitPeriod, now, scheduleOptions);
      evaluateExit = p !== undefined;
      if (p !== undefined) lastExitPeriod = p;
    }

    // Expiry day (§8.3, ADR 0123): what is still held closes from 15:00.
    if (optionLegs) for (const c of activeCycles()) closeExpiring(c, now);

    for (const c of activeCycles()) {
      scheduleLegs(c, c.entryLegs, c.entryTriggeredAt, now);
      if (c.state === 'open' && !evaluateExit && c.exitLegs.length === 0)
        c.exitLegs = exitLegsFor(c);
      if (c.state === 'open' && evaluateExit) {
        // Exit when may read each holding's best close since entry (N217): keep it first.
        if (holding.any) updatePeaks(c, now);
        const exitRec = groupOf(c).exitRec;
        const row = exitRec.record(iso(now), cycleView(c), c.no);
        const truth = row.truth ?? undefined;
        const before = { ...c.exitTrigger };
        // A slot's Exit has no trigger: it exits on any bar its condition is true (ADR 0049).
        const exitTrigger = c.def.exit.trigger;
        const fires = exitTrigger
          ? stepTrigger(c.exitTrigger, truth, now, exitTrigger)
          : exitFiresDirectly(truth);
        if (fires) {
          exitRec.markFired(row);
          c.state = 'exiting';
          if (v12) c.exitReason = 'condition';
          c.events.set('entry_trigger', c.events.get('entry_trigger') ?? now);
          c.legEvents.set('exit:trigger', now);
        } else if (truth === true && exitTrigger) {
          row.outcome = whyNotFired(before, c.exitTrigger, now, exitTrigger);
        }
        if (c.exitLegs.length === 0) c.exitLegs = exitLegsFor(c);
        // The time stop, combined with the Exit condition by OR (v1.2 item 4).
        if (c.state === 'open' && timeStopReached(c.def, c.events.get('entry_partial_fill'), now))
          forceExit(c, now, 'time_stop');
        // The ATR stop, also by OR (v1.2 item 9): a close beyond the level fixed at entry.
        if (c.state === 'open' && checkAtrStop(c)) forceExit(c, now, 'atr_stop');
        // The expected-move exit, also by OR (ADR 0053).
        if (c.state === 'open' && checkExpectedMove(c)) forceExit(c, now, 'expected_move');
        // The trailing stop, also by OR (ADR 0059).
        if (c.state === 'open' && checkTrailingStop(c, now)) forceExit(c, now, 'trailing_stop');
        // Option-style exits on the contract's close (§8.4, ADR 0123), also by OR.
        if (c.state === 'open' && optionLegs) {
          const why = optionExitOf(c.def.exit.rules, optionHoldings(c), nyDate(iso(now - 1)));
          if (why) forceExit(c, now, why);
          // Phase O3: the roll rule, when no exit fired.
          else if (optionRollDue(c.def.exit.rules, optionHoldings(c), nyDate(iso(now - 1))))
            rollOptions(c, now);
        }
      }
      if (c.state === 'open' || c.state === 'exiting') {
        const exitTriggeredAt = c.state === 'exiting' ? c.legEvents.get('exit:trigger') : undefined;
        scheduleLegs(c, c.exitLegs, exitTriggeredAt, now);
        if (c.state === 'open' && c.exitLegs.some((l) => l.status !== 'waiting'))
          c.state = 'exiting';
      }
      settle(c, now);
    }
    dropNotFunded();
    // Flatten at session end (N256), after Exit when on the session's last bar.
    if (sessionEnds.has(now)) for (const c of activeCycles()) closeAtSessionEnd(c, now);
    for (const c of activeCycles()) closeStoppedBars(c, now);

    const { gross, net } = positionValue();
    equity.push({
      time: iso(now),
      equity: cash.plus(net).toDecimalPlaces(2).toString(),
      cash: cash.toDecimalPlaces(2).toString(),
      grossExposure: gross.toDecimalPlaces(2).toString(),
      netExposure: net.toDecimalPlaces(2).toString(),
    });
    if (tracer) traceStep(tracer, now, cash.plus(net));
    if (groupTracer) traceGroupStep(groupTracer, now, cash.plus(net));
  }

  // ---------------------------------------------------------------------------
  // Wrap up

  // Contracts a pick needed bars for (ADR 0123): the loader fetches them and runs again.
  if (optionsNeeded.size > 0) onOptionBarsNeeded?.([...optionsNeeded]);
  const stillWorking = working().length;
  if (stillWorking > 0)
    warnings.add(
      'working_at_end',
      'Orders still working when the test ended were not filled',
      stillWorking,
    );
  const openAtEnd = activeCycles().filter(
    (c) => c.state !== 'entering' || c.firstFill !== undefined,
  );
  if (openAtEnd.length > 0) {
    warnings.add(
      'open_at_end',
      'Cycles still open at the end are valued at the last close',
      openAtEnd.length,
    );
  }
  if (excludedNoValue.size > 0) {
    warnings.add(
      'selection_no_value',
      `${excludedNoValue.size} universe members were left out of some rankings because their metric had no value (fewer bars than the lookback needs); see the ranking table`,
    );
  }
  if (roundsDropped > 0) {
    warnings.add(
      'selection_log_truncated',
      `The selection log keeps the first ${MAX_SELECTION_ROUNDS} evaluations; ${roundsDropped} later ones are not shown`,
    );
  }
  if (stoppedPositions.length > 0)
    warnings.add('bars_stopped', stoppedBarsText(stoppedPositions), stoppedPositions.length);
  const evaluatedSteps = entryEvaluations;
  if (mode === 'none' && evaluatedSteps > 0 && unknownEntrySteps / evaluatedSteps > 0.2) {
    warnings.add(
      'insufficient_data',
      `The Entry conditions could not be evaluated on ${pctNumber((unknownEntrySteps / evaluatedSteps) * 100)}% of bars for lack of data`,
    );
  }
  if (staleSteps > 0) {
    warnings.add(
      'stale_data',
      'Some bars were missing, so conditions on them were unknown on those bars',
      staleSteps,
    );
  }

  // Per-instrument P/L and the trailing stop's last check, for the cycle card (N166).
  const cycleDetails: CycleDetail[] = cycles
    .filter((c) => c.firstFill !== undefined || c.pick)
    .map((c) => {
      const stillOpen = c.state !== 'closed' && c.state !== 'aborted';
      const instrumentsPnl = [...c.positions].map(([id, p]) => {
        const value = money(p.quantity.times(mark(id) ?? ZERO), id);
        return {
          instrumentId: id,
          symbol: symbol(id),
          grossPnl: p.grossCash.plus(value).toDecimalPlaces(2).toString(),
          costs: p.commission.plus(p.slippage).plus(p.borrow).toDecimalPlaces(2).toString(),
          netPnl: p.cash.plus(value).toDecimalPlaces(2).toString(),
          // An open cycle's valuation at the end of the test (N460).
          ...(stillOpen && !p.quantity.isZero() ? { end: endValuation(id, p.quantity) } : {}),
        };
      });
      const t = c.trail;
      return {
        cycle: c.no,
        instruments: instrumentsPnl,
        ...(c.pick ? { pick: c.pick } : {}),
        ...(t
          ? {
              trailingStop: {
                percent: t.percent,
                direction: t.long ? ('long' as const) : ('short' as const),
                entryPrice: t.entryPrice.toDecimalPlaces(4).toString(),
                peak: t.peak.toDecimalPlaces(4).toString(),
                level: t.level.toDecimalPlaces(4).toString(),
                close: t.close.toDecimalPlaces(4).toString(),
                time: iso(t.time),
                checks: t.checks,
                hit: t.hit,
              },
            }
          : {}),
      };
    });

  // The book at the end of the test (N460): the final equity point's figures,
  // every holding at the last close it was valued at.
  const endBook = ((): EndBook | undefined => {
    const last = equity[equity.length - 1];
    const held: PositionTimelineRow['after']['holdings'] = [];
    for (const [id, q] of portfolio) {
      if (q.isZero()) continue;
      const v = endValuation(id, q);
      held.push({
        label: isOption(id) ? symbol(id) : `${symbol(id)} shares`,
        symbol: symbol(id),
        qty: q.toNumber(),
        cost: (avgCost.get(id) ?? ZERO).toDecimalPlaces(4).toString(),
        mark: v.mark,
        value: v.value,
      });
    }
    if (!last || held.length === 0) return undefined;
    return {
      on: nyDate(last.time),
      time: last.time,
      after: {
        cash: last.cash,
        reserved: '0',
        free: last.cash,
        holdings: held,
        equity: last.equity,
        exposure: last.grossExposure,
      },
    };
  })();

  // Each timeline row at its own date's close (N460): the price the equity
  // curve values that date at, so a report reads on one date basis. The row's
  // `mark` (the close when the fill happened) and every figure stay as they are.
  const datesOf = new Map<string, string[]>();
  const dayClose = (id: string, on: string): { close: Decimal; on: string } | undefined => {
    const key = execKey(id);
    const bars = series.get(key) ?? [];
    let dates = datesOf.get(key);
    if (!dates) {
      dates = bars.map((b) => nyDate(b.start));
      datesOf.set(key, dates);
    }
    let lo = 0;
    let hi = dates.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if ((dates[mid] as string) <= on) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    const bar = bars[found];
    return bar ? { close: bar.close, on: dates[found] as string } : undefined;
  };
  for (const row of timeline) {
    let net = ZERO;
    let gross = ZERO;
    const held: HeldContract[] = [];
    for (const h of row.after.holdings) {
      const id = idOfSymbol.get(h.symbol);
      const c = id ? dayClose(id, row.on) : undefined;
      if (!id || !c) {
        h.dayMark = null;
        h.dayValue = '0';
        continue;
      }
      const q = new Decimal(h.qty);
      const value = money(q.times(c.close), id);
      h.dayMark = c.close.toDecimalPlaces(4).toString();
      if (c.on !== row.on) h.dayMarkOn = c.on;
      h.dayValue = value.toDecimalPlaces(2).toString();
      net = net.plus(value);
      const option = instruments.get(id)?.option;
      if (option)
        held.push({
          ...option,
          quantity: q,
          mark: c.close,
          multiplier: multiplierOf(id) ?? '100',
        });
      else gross = gross.plus(value.abs());
    }
    if (held.length > 0) gross = gross.plus(heldOptionsExposure(held));
    row.after.dayEquity = new Decimal(row.after.cash).plus(net).toDecimalPlaces(2).toString();
    row.after.dayExposure = gross.toDecimalPlaces(2).toString();
  }

  const trades: BacktestTrade[] = cycles
    .filter((c) => c.firstFill !== undefined || c.state === 'aborted')
    .map((c) => {
      let gross = ZERO;
      let net = ZERO;
      let costs = ZERO;
      for (const [id, p] of c.positions) {
        const value = money(p.quantity.times(mark(id) ?? ZERO), id);
        gross = gross.plus(p.grossCash).plus(value);
        net = net.plus(p.cash).plus(value);
        costs = costs.plus(p.commission).plus(p.slippage).plus(p.borrow);
      }
      const legs = [...c.entryLegs, ...c.exitLegs, ...c.flattenLegs]
        .filter((l) => l.filled.gt(0))
        .map((l) => ({
          legId: l.leg.id,
          legLabel: l.leg.legLabel,
          phase: l.phase,
          instrumentId: l.leg.instrumentId,
          symbol: symbol(l.leg.instrumentId),
          side: l.side,
          quantity: l.filled.toString(),
          averagePrice: l.filled.gt(0) ? l.cost.div(l.filled).toDecimalPlaces(4).toString() : null,
        }));
      const entryAt = c.events.get('entry_partial_fill');
      const status: BacktestTrade['status'] =
        c.state === 'closed' ? 'closed' : c.state === 'aborted' ? 'aborted' : 'open';
      return {
        cycle: c.no,
        status,
        entryTime: entryAt === undefined ? null : iso(entryAt),
        exitTime: status === 'closed' && c.lastFill !== undefined ? iso(c.lastFill) : null,
        legs,
        grossPnl: gross.toDecimalPlaces(2).toString(),
        costs: costs.toDecimalPlaces(2).toString(),
        netPnl: net.toDecimalPlaces(2).toString(),
        returnPct: c.entryValue.gt(0)
          ? net.div(c.entryValue).times(HUNDRED).toDecimalPlaces(2).toString()
          : null,
        ...(c.entryValue.gt(0) ? { entryValue: c.entryValue.toDecimalPlaces(2).toString() } : {}),
        ...((v12 || c.exitReason === 'bars_stopped') && status === 'closed'
          ? { exitReason: c.exitReason ?? 'condition' }
          : {}),
        // Two-sided strategies say which group and direction each trade took (v1.2 item 8).
        ...(twoSided ? { direction: groupOf(c).direction, group: groupOf(c).label } : {}),
        // Risk sizing and the ATR stop, so each trade can be checked by hand (v1.2 item 9).
        ...withSizing(sizingOf(c)),
        ...(c.atrStop
          ? {
              atrStop: {
                atr: c.atrStop.atr.toDecimalPlaces(4).toString(),
                atrMultiple: c.atrStop.atrMultiple,
                direction: c.atrStop.long ? ('long' as const) : ('short' as const),
                entryPrice: c.atrStop.entryPrice.toDecimalPlaces(4).toString(),
                level: c.atrStop.level.toDecimalPlaces(4).toString(),
              },
            }
          : {}),
        ...(c.expectedMove
          ? {
              expectedMove: {
                movePct: c.expectedMove.movePct.toDecimalPlaces(6).toString(),
                horizon: c.expectedMove.horizon,
                multiple: c.expectedMove.multiple,
                side: c.expectedMove.side,
                direction: c.expectedMove.long ? ('long' as const) : ('short' as const),
                entryPrice: c.expectedMove.entryPrice.toDecimalPlaces(4).toString(),
                lower: c.expectedMove.lower.toDecimalPlaces(4).toString(),
                upper: c.expectedMove.upper.toDecimalPlaces(4).toString(),
              },
            }
          : {}),
      };
    });

  /** Why a leg that was never sent stayed unsent when the test ended. */
  function unsentReason(s: LegState): string {
    const c = s.cycle;
    if (c.state === 'aborted' || c.state === 'closed') return 'not_needed';
    if (s.phase === 'exit' && c.state !== 'exiting') return 'exit_not_triggered';
    const list = s.phase === 'entry' ? c.entryLegs : s.phase === 'exit' ? c.exitLegs : [];
    const prev = list[list.indexOf(s) - 1];
    if (
      prev &&
      ((ex.multiLegPolicy === 'after_prior_fill' && prev.status !== 'filled') ||
        (ex.multiLegPolicy === 'sequential' && prev.status === 'waiting'))
    )
      return 'waiting_for_prior_leg';
    if (s.phase === 'entry' && c.entryTriggeredAt === undefined && !c.def.execution.timingOnly)
      return 'entry_not_triggered';
    return 'timing_not_due';
  }

  function orderReport(): BacktestOrder[] {
    const phaseRank = { entry: 0, exit: 1, flatten: 2 } as const;
    const ordered = allLegs
      .map((s, i) => ({ s, i }))
      .sort(
        (a, b) =>
          a.s.cycle.no - b.s.cycle.no || phaseRank[a.s.phase] - phaseRank[b.s.phase] || a.i - b.i,
      );
    return ordered.map(({ s }) => {
      let outcome: BacktestOrder['outcome'];
      let reason = s.reason ?? null;
      let detail = s.detail;
      switch (s.status) {
        case 'filled':
        case 'partial':
        case 'canceled':
        case 'skipped':
          outcome = s.status;
          break;
        case 'failed':
          outcome = 'rejected';
          break;
        case 'working': {
          outcome = 'working_at_end';
          const o = s.order;
          if (!o?.firstBarSeen) reason = 'no_bar_after';
          else if (o.type === 'limit' || (o.type === 'stop_limit' && o.stopTriggered))
            reason = 'limit_not_reached';
          else if (o.type === 'stop' || o.type === 'stop_limit') reason = 'stop_not_reached';
          else reason = 'volume_cap';
          detail = {};
          break;
        }
        case 'waiting':
          outcome = 'not_sent';
          reason = unsentReason(s);
          detail = {};
          break;
      }
      return {
        cycle: s.cycle.no,
        phase: s.phase,
        legId: s.leg.id,
        legLabel: s.leg.legLabel,
        instrumentId: s.leg.instrumentId,
        symbol: symbol(s.leg.instrumentId),
        side: s.side,
        orderType: s.leg.orderType,
        timeInForce: s.leg.timeInForce,
        outcome,
        reason,
        detail,
        decidedAt: s.decidedAt === undefined ? null : iso(s.decidedAt),
        activeFrom: s.submittedAt === undefined ? null : iso(s.submittedAt),
        endedAt: s.endedAt === undefined ? null : iso(s.endedAt),
        quantity: s.status === 'waiting' || s.quantity.isZero() ? null : s.quantity.toString(),
        limitPrice: dec(s.limit),
        stopPrice: dec(s.stop),
        referencePrice: dec(s.reference),
        filledQuantity: s.filled.toString(),
        averagePrice: s.filled.gt(0) ? dec(s.cost.div(s.filled)) : null,
        fills: s.fillCount,
        barsWorking: s.barsWorking,
        bestPrice: dec(s.bestPrice),
        ...(s.fitted ? { sizedAtFill: s.fitted } : {}),
      };
    });
  }

  const byInstrument = new Map<
    string,
    { gross: Decimal; net: Decimal; costs: Decimal; legs: Set<string>; fills: number }
  >();
  for (const c of cycles) {
    for (const [id, p] of c.positions) {
      const value = money(p.quantity.times(mark(id) ?? ZERO), id);
      const agg = byInstrument.get(id) ?? {
        gross: ZERO,
        net: ZERO,
        costs: ZERO,
        legs: new Set<string>(),
        fills: 0,
      };
      agg.gross = agg.gross.plus(p.grossCash).plus(value);
      agg.net = agg.net.plus(p.cash).plus(value);
      agg.costs = agg.costs.plus(p.commission).plus(p.slippage).plus(p.borrow);
      byInstrument.set(id, agg);
    }
  }
  for (const f of fills) {
    const agg = byInstrument.get(f.instrumentId);
    if (!agg) continue;
    agg.fills += 1;
    if (f.phase !== 'flatten') agg.legs.add(f.legLabel);
  }
  const contributions: InstrumentContribution[] = [...byInstrument].map(([id, a]) => ({
    instrumentId: id,
    symbol: symbol(id),
    legs: [...a.legs],
    grossPnl: a.gross.toDecimalPlaces(2).toString(),
    costs: a.costs.toDecimalPlaces(2).toString(),
    netPnl: a.net.toDecimalPlaces(2).toString(),
    fills: a.fills,
  }));

  return {
    conditions: { entry: entryConditions.report(), exit: exitConditions.report() },
    ...(groups.length > 1
      ? {
          groupConditions: groups.slice(1).map((g) => ({
            id: g.key as string,
            label: g.label,
            direction: g.direction,
            entry: g.entryRec.report(),
            exit: g.exitRec.report(),
            legIds: [...g.definition.entry.orders, ...g.definition.exit.orders].map((o) => o.id),
          })),
        }
      : {}),
    orders: orderReport(),
    symbols: Object.fromEntries([...usedInstruments].map((id) => [id, symbol(id)])),
    engineVersion: ENGINE_VERSION,
    dataVersions: data.dataVersions,
    assumptions: [
      ...describeAssumptions(inputs, { auctionOpens: usedAuctionOpens(data.warnings) }),
      ...(optionLegs && optionsData?.openingVwap ? [OPTIONS_OPENING_VWAP_ASSUMPTION] : []),
      ...(optionLegs ? skipNoOpenInterestAssumptions(def) : []),
      ...shortAssumptions(),
      ...riskAssumptions(),
    ],
    sharpeMethod: SHARPE_METHOD,
    metrics: computeMetrics({
      initial,
      equity,
      trades,
      orders: submitted,
      fills: fills.length,
      commission: commissionTotal,
      slippage: slippageTotal,
      borrow: borrowTotal,
      stoppedPositions,
    }),
    equity,
    trades,
    fills,
    contributions,
    warnings: (() => {
      const adjusted = [...fillProblems.values()].reduce((a, b) => a + b, 0);
      if (adjusted > 0)
        warnings.add(OPTION_FILL_ADJUSTED_CODE, optionFillAdjustedText(fillProblems), adjusted);
      return warnings.list();
    })(),
    ...(mode !== 'none' ? { selections: selectionLog() } : {}),
    cycles: cycleDetails,
    plan: runPlan(),
    timeline,
    ...(endBook ? { endBook } : {}),
    ...(tracer
      ? {
          trace: tracer.finish({
            initialEquity: initial,
            fills,
            trades,
            entryBars: entryConditions.allBars(),
            exitBars: exitConditions.allBars(),
          }),
        }
      : {}),
    ...(groupTracer
      ? {
          groupTrace: groupTracer.finish({ initialEquity: initial, fills, trades }),
          traceTrades: groupTracer.tradeRows({ fills, trades }),
          traceKind: 'group' as const,
          traceFeatureDay: traceFeatureDay(def),
        }
      : {}),
  };

  /** One traced group step (N998): the holdings, and every member's open and close for next returns. */
  function traceGroupStep(t: GroupTracer, now: number, equityNow: Decimal) {
    const closes = new Float64Array(t.tracked.length).fill(NaN);
    const opens = new Float64Array(t.tracked.length).fill(NaN);
    t.tracked.forEach((id, i) => {
      const bar = view.latest(execKey(id));
      if (bar && Date.parse(bar.end) === now) {
        closes[i] = bar.close.toNumber();
        opens[i] = bar.open.toNumber();
      }
    });
    const held: { instrumentId: string; quantity: Decimal; value: Decimal }[] = [];
    let value = ZERO;
    for (const [id, quantity] of portfolio) {
      if (quantity.isZero()) continue;
      const px = mark(id);
      const v = px ? money(quantity.times(px), id) : ZERO;
      value = value.plus(v);
      held.push({ instrumentId: id, quantity, value: v });
    }
    t.step({ time: iso(now), equity: equityNow, value, held }, closes, opens);
  }

  /** One traced step (N997): the asset's bar, the holding, and the stops its Exit watched. */
  function traceStep(t: SessionTracer, now: number, equityNow: Decimal) {
    const id = t.instrumentId;
    const latest = view.latest(execKey(id));
    const close = mark(id);
    const quantity = portfolio.get(id) ?? ZERO;
    const open = activeCycles().filter((c) => !flat(c));
    const stops: TraceStep['stops'] = [];
    for (const c of open) {
      if (!close) break;
      if (c.atrStop) stops.push({ kind: 'atr_stop', level: c.atrStop.level, reads: close });
      if (c.trail && c.trail.time === now)
        stops.push({ kind: 'trailing_stop', level: c.trail.level, reads: close });
      if (c.expectedMove)
        stops.push({
          kind: 'expected_move',
          level: c.expectedMove.long ? c.expectedMove.lower : c.expectedMove.upper,
          reads: close,
        });
    }
    if (trail && risk.trailingStopPct && trail.firedAt === undefined && open.length > 0) {
      const floor = new Decimal(trail.bestEquity).minus(
        new Decimal(trail.invested).times(risk.trailingStopPct).div(100),
      );
      stops.push({ kind: 'strategy_trail', level: floor, reads: equityNow });
    }
    const cycle = (open[0] ?? activeCycles()[0])?.no;
    t.step({
      time: iso(now),
      ...(latest && Date.parse(latest.end) === now ? { bar: latest } : {}),
      quantity,
      value: close ? money(quantity.times(close), id) : ZERO,
      equity: equityNow,
      ...(cycle !== undefined ? { cycle } : {}),
      stops,
    });
  }

  /** A holding at the last close the run valued it at (N460). */
  function endValuation(id: string, quantity: Decimal): EndValuation {
    const bar = view.latest(execKey(id));
    return {
      quantity: quantity.toString(),
      mark: bar ? bar.close.toDecimalPlaces(4).toString() : null,
      markTime: bar ? bar.end : null,
      value: bar ? money(quantity.times(bar.close), id).toDecimalPlaces(2).toString() : '0',
    };
  }

  /** The strategy's three parts as the run read them (N220, ADR 0073). */
  function runPlan(): RunPlan {
    const t = def.trade;
    const trade: RunPlan['trade'] =
      t.kind === 'group'
        ? {
            kind: 'group',
            universe:
              t.universe.type === 'builtin'
                ? { type: 'builtin', id: t.universe.id }
                : { type: 'list', size: t.universe.instrumentIds.length },
            ...(t.filter && hasComparisons(t.filter) ? { filter: t.filter } : {}),
            ...(t.ranking
              ? {
                  ranking: {
                    metric: t.ranking.metric,
                    params: t.ranking.params,
                    direction: t.ranking.direction,
                    count: t.ranking.count,
                  },
                }
              : {}),
          }
        : {
            kind: 'assets',
            symbols: [...new Set(def.entry.orders.map((o) => symbol(o.instrumentId)))],
          };
    return {
      trade,
      entrySchedule: scheduleLabel(schedule),
      exitSchedule: exitSchedule ? scheduleLabel(exitSchedule) : null,
      perCandidate: perCandidateEntry,
    };
  }

  function withSizing(sizing: RiskSizing | undefined): { sizing?: RiskSizing } {
    return sizing ? { sizing } : {};
  }

  /** The first Entry leg's risk-sizing record, if it was risk-sized. */
  function sizingOf(c: Cycle): RiskSizing | undefined {
    return c.entryLegs.find((l) => l.sizing)?.sizing;
  }

  /** What risk sizing and the ATR stop assume (v1.2 item 9). */
  function riskAssumptions(): string[] {
    const defs = groups.map((g) => g.definition);
    const sized = defs.some((d) => d.entry.orders.some((o) => sizesFromAtr(o)));
    const stopped = defs.some((d) => atrStopOf(d));
    const out: string[] = [];
    if (sized || stopped)
      out.push(
        'ATR is the average true range of daily bars on the same price basis as fills, as of the bar Entry was decided on',
      );
    if (sized)
      out.push(
        'Risk-sized quantities are floor(equity × risk % ÷ (ATR × multiple)) in whole lots, lowered to fit buying power, the maximum order size and the maximum exposure; no order is placed when that is 0 or the ATR has too little history',
      );
    // Stops read closes at the Check Exit bar size (O144, ADR 0073).
    const closes = stopCloseWord(def);
    if (stopped)
      out.push(
        `The ATR stop is fixed at entry (entry price ∓ multiple × ATR) and does not trail; a ${closes} close beyond it exits at the next bar, like the other exits`,
      );
    if (defs.some((d) => trailingStopRuleOf(d)))
      out.push(
        `The trailing stop starts at the entry price and follows the best ${closes} close since entry; a ${closes} close more than the percent below it (above it, for a short) exits at the next bar, like the other exits`,
      );
    if (defs.some((d) => expectedMoveRuleOf(d)))
      out.push(
        `The expected-move exit captures the latest recorded options expected move (as of the bar Entry was decided on) and fixes the band entry × (1 ± multiple × move); a ${closes} close beyond it exits at the next bar, like the other exits`,
      );
    // Exit when's values kept for each holding (N217, N221).
    const fields = new Set(holdingExprs(def).map((e) => e.field));
    if (fields.has('off_peak_pct'))
      out.push(
        `Off best close since entry: the best close starts at the entry price and follows each ${closes} close at a Check Exit; the value is how far the latest close is below it, in percent (above the lowest, for a short)`,
      );
    if (fields.has('days_held'))
      out.push(
        'Trading days held counts NYSE trading days from the day Entry first filled, that day included, up to the last closed day at each Check Exit',
      );
    if (fields.has('atrs_below_entry'))
      out.push(
        `Below entry, in ATRs at entry: the ATR of daily bars on the fill price basis is fixed on the bar Entry was decided on; the value is (entry price − ${closes} close) ÷ that ATR (reversed for a short)`,
      );
    if (fields.has('expected_moves_1d') || fields.has('expected_moves_5d'))
      out.push(
        `Move since entry, in expected moves: the latest recorded options expected move is fixed on the bar Entry was decided on; the value is (${closes} close − entry price) ÷ (entry price × that move), positive in the holding's favour`,
      );
    return out;
  }

  /** What a back test with short entries assumes (v1.2 item 8). */
  function shortAssumptions(): string[] {
    const shorted = new Set<string>();
    for (const g of groups)
      for (const o of g.definition.entry.orders)
        if (o.side === 'sell_short') shorted.add(o.instrumentId);
    if (shorted.size === 0) return [];
    const unknown = [...shorted].filter((id) => instruments.get(id)?.shortable == null);
    return [
      'Short trades make (entry price − exit price) × quantity, less costs; margin requirements, margin calls and forced buy-ins are not modelled',
      ...(unknown.length > 0
        ? [
            `Whether ${unknown.map(symbol).join(', ')} can be borrowed is unknown, so the test assumes ${unknown.length === 1 ? 'it' : 'they'} can be sold short`,
          ]
        : []),
    ];
  }

  function selectionLog(): SelectionLog {
    const ref = mode === 'selection' ? selection?.ranking : rankedLegs(def)?.ranking;
    return {
      kind: mode === 'selection' ? 'ranking' : 'legs',
      metric: ref ? { metric: ref.metric, params: ref.params } : null,
      direction: mode === 'selection' ? (selection?.direction ?? 'desc') : 'desc',
      schedule: scheduleLabel(schedule),
      exclusionLabels: EXCLUSION_LABELS,
      rounds: selectionRounds,
    };
  }
}
