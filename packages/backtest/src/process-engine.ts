import { twoDecimalsPlain, shownPct } from '@tm/domain';
import {
  assetSide,
  awaitsEntry,
  initialTriggerState,
  rearmEntryTrigger,
  releaseWaiting,
  stepTrigger,
  waitingTracks,
  blockAction,
  blockLegIds,
  blockName,
  blockRollDays,
  blockExitDue,
  appDelta,
  deltaExitOf,
  deltaTouch,
  pinExitOf,
  pinLegDue,
  pinLegWords,
  positionExits,
  optionStopWords,
  type LegDeltaReading,
  type BlockExitHit,
  completeEmptySells,
  contractInWords,
  isAssetBlock,
  isLegSet,
  isPeriodEnd,
  isSingleSoldOption,
  isSoldSet,
  moveWords,
  nextTradingDay,
  normalSchedule,
  nyDate,
  ivGateCheck,
  ivGateRange,
  netCreditCheck,
  signalAt,
  OPTIONS_BACKTEST_LABEL,
  optionFillPrice,
  processBlocks,
  resolveTracks,
  setPosition,
  shortNearTheMoney,
  soldSetReserve,
  sizeAssets,
  sizeProcess,
  startTracks,
  wheelCash,
  wheelRollDue,
  wheelDecisionTime,
  wheelStrikeFloor,
  WHEEL_DEFAULTS,
  type AssetWant,
  type Bar,
  type BlockWant,
  type BlockWithLeg,
  type ContractListEntry,
  type MarketExpr,
  type PlannedOrder,
  type ProcessMove,
  type ProcessSale,
  type ProcessTrack,
  type SaleCloseKind,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import type { OptionMinuteBar } from './options-history';
import {
  planExprs,
  seriesExprs,
  seriesKey,
  watchOnlyInstruments,
  type InstrumentRef,
  type LoadedData,
  type SeriesPlan,
} from './data';
import { ConditionRecorder, entryCheckWords, whyNotFired } from './explain';
import { MarketView } from './market';
import { describeAssumptions, usedAuctionOpens, type BacktestInputs } from './inputs';
import { computeMetrics } from './metrics';
import {
  checkOptionFill,
  intrinsicValue,
  OPTION_FILL_ADJUSTED_CODE,
  optionFillAdjustedText,
  optionInstrumentId,
  pickContract,
  skipNoOpenInterestAssumptions,
  type OptionFillProblem,
  type OptionsBacktestData,
} from './options';
import {
  SHARPE_METHOD,
  type BacktestFill,
  type BacktestResult,
  type EquityPoint,
  type ProcessEntryReading,
  type ProcessExitCheck,
  type ProcessExpiryClose,
  type ProcessRunReport,
  type ProcessSaleRow,
  type ProcessShareTradeRow,
  type ProcessTimelineHolding,
  type ProcessTimelineRow,
} from './results';

/**
 * The options process back test (process back tests design v0.2, ADR 0132,
 * N447). It walks the process's blocks on daily bars with a simulated book of
 * cash, shares and contracts, deciding as the paper runtime does with the
 * same domain rules (`resolveTracks`, `sizeProcess`, `sizeAssets`,
 * `blockExitDue`, `setPosition`, `wheelRollDue`, `completeEmptySells`):
 *
 * - D1: each scheduled day's close decides, on that day's closes and chain;
 *   orders fill at the next open (contracts ± the options slippage of premium,
 *   shares ± the run's bps), never at prices the decision couldn't see.
 * - A contract with no bar on its fill day leaves its order waiting, up to 5
 *   trading days, then it lapses. While any order waits, nothing new is
 *   decided (as on paper, where no decision runs while an order works); held
 *   positions' exits and expiries still run.
 * - Exits read each day's contract closes; their closes go at the next open.
 * - A roll's buy-back and the block's new contract go at the same open, the
 *   new contract picked from the decision day's chain (v0.2 fix 3).
 * - Expiry day: a bought contract closes at that day's close (or settles at
 *   its intrinsic value when it didn't trade) and counts as Expired; a sold
 *   one in the money by any amount on the underlying's close is assigned (D2),
 *   otherwise it expires worthless. No early assignment (D3).
 *
 * Sold leg sets are PB2: `startBacktest` refuses them until then.
 */

export const PROCESS_ENGINE_VERSION = 'process@1';

/** Trading days an open order waits for its contract's next bar before it lapses (v0.2 fix 2). */
export const ORDER_WAIT_DAYS = 5;

export const PROCESS_ASSUMPTIONS = [
  'Options process: each scheduled day is decided after its close, on that day’s closes and contract list, and its orders fill at the next open, a day later than a paper run’s Entry check time',
  'Options fill at the contract’s daily open plus or minus the options slippage, and are valued at their daily close (trade prices, not quotes)',
  'An order whose contract did not trade waits for its next bar, up to 5 trading days, then lapses; nothing new is decided while an order waits',
  'Profit targets and closes before expiry are checked on each day’s close and filled at the next open',
  'On expiry day a sold contract in the money by any amount is assigned; one out of the money expires worthless; a bought one is closed at that day’s close, or settled at its value when it did not trade',
  'Early assignment is not simulated, so a sold contract is assigned only at expiry',
  'The underlying is priced split-adjusted only, as strikes are',
];

/** N734: how a process that waits for its Entry conditions checks them. */
export const PROCESS_ENTRY_WAIT_ASSUMPTION =
  'A unit set to wait for the Entry conditions checks them at each scheduled day’s decision, after the close, on every bar finished by the next morning (a daily value is that day’s close), as a paper run reads them at its Entry check time; while it waits it holds no new position';

/** N664: the same, for a run whose options fill at the first 30 minutes' trades. */
export const PROCESS_ASSUMPTIONS_VWAP = PROCESS_ASSUMPTIONS.map((a) =>
  a.startsWith('Options fill at')
    ? 'Options fill at the volume-weighted price of each contract’s trades in the first 30 minutes after the open, plus or minus the options slippage, and are valued at their daily close (trade prices, not quotes)'
    : a.startsWith('An order whose contract did not trade')
      ? 'An order whose contract did not trade in the first 30 minutes waits for its next day that did, up to 5 trading days, then lapses; nothing new is decided while an order waits'
      : a,
);

export interface ProcessSimulationInput {
  definition: StrategyDefinition;
  instruments: ReadonlyMap<string, InstrumentRef>;
  inputs: BacktestInputs;
  data: LoadedData;
  /** Every contract of the underlying, active and expired. */
  contracts: ReadonlyMap<string, readonly ContractListEntry[]>;
  /** Loads the daily bars of these contracts into `bars` (by OCC symbol). */
  loadBars: (symbols: readonly string[]) => Promise<void>;
  /** Contract bars loaded so far; `loadBars` adds to it. */
  bars: Map<string, Bar[]>;
  slippagePct: string;
  /** N664: contract bars open at the first 30 minutes' trade VWAP. */
  openingVwap?: boolean;
  /**
   * N928: intraday mode. Each block's exits are checked every 5 minutes on the
   * contracts' last 1-minute close, and a fired exit closes at the next 1-minute
   * trade within 30 minutes (its VWAP, plus or minus slippage). Contracts with
   * no 1-minute bars keep the daily checks.
   */
  intraday?: {
    /** 1-minute bars by contract (OCC symbol); `loadMinutes` adds to it. */
    minutes: Map<string, OptionMinuteBar[]>;
    loadMinutes: (symbols: readonly string[], from: string, to: string) => Promise<void>;
    /**
     * The underlying's 5-minute bars (split-adjusted only, as its daily series).
     * With them, each scheduled decision is made at the schedule's own time on
     * the underlying's price then, and its orders fill at the next 1-minute trades.
     */
    underlying?: readonly Bar[];
  };
}

/** N928: contract bars as known before `upTo`'s next session: those of days up to it. */
class BarsUpTo extends Map<string, readonly Bar[]> {
  constructor(
    private readonly all: ReadonlyMap<string, readonly Bar[]>,
    private readonly upTo: string,
  ) {
    super();
  }
  override get(symbol: string): readonly Bar[] | undefined {
    const list = this.all.get(symbol);
    if (!list) return undefined;
    let n = list.length;
    while (n > 0 && nyDate((list[n - 1] as Bar).start) > this.upTo) n--;
    return n === list.length ? list : list.slice(0, n);
  }
  override has(symbol: string): boolean {
    return this.all.has(symbol);
  }
}

/** N928: the Assumption a run in intraday mode adds, and its warning codes. */
export const PROCESS_INTRADAY_ASSUMPTION =
  'Intraday (1-minute): the exits are checked every 5 minutes on each contract’s last 1-minute trade price; a fired exit closes at the next 1-minute trade within 30 minutes (its volume-weighted price, plus or minus the options slippage), a set only when every leg trades in that window, and otherwise is checked again; at the close it is checked as on a daily run. The delta and pin exits stay on the daily timing';
export const PROCESS_INTRADAY_CODE = 'process_intraday';
export const PROCESS_INTRADAY_DAILY_CODE = 'process_intraday_daily_fallback';
export const PROCESS_INTRADAY_LATE_CODE = 'process_intraday_decided_at_close';
/** N928: the Assumption when the decisions too are made at the schedule's time. */
export const PROCESS_INTRADAY_ENTRY_ASSUMPTION =
  'Intraday (1-minute): each scheduled decision is made at the schedule’s own time (as a paper run’s Entry check time) on the underlying’s price then, with contracts chosen and sized on the previous close; its orders fill at each contract’s next 1-minute trade within 30 minutes (its volume-weighted price, plus or minus the options slippage), a sold set only when every leg trades, and otherwise lapse until the next scheduled decision';

/** N928: minutes between intraday exit checks, and how long a fired exit waits for a trade. */
export const INTRADAY_CHECK_MINUTES = 5;
export const INTRADAY_FILL_WAIT_MINUTES = 30;

/** The underlying's daily series, split-adjusted only so it compares with strikes. */
export function processSeriesExpr(def: StrategyDefinition): MarketExpr | undefined {
  const underlyingId = processBlocks(def)[0]?.leg?.instrumentId;
  if (!underlyingId) return undefined;
  return {
    kind: 'market',
    id: `process:${underlyingId}`,
    instrumentId: underlyingId,
    field: 'close',
    interval: '1d',
    adjustment: 'split_only',
    session: 'regular',
    offset: 0,
  };
}

export function planProcessSeries(def: StrategyDefinition, inputs: BacktestInputs): SeriesPlan[] {
  const e = processSeriesExpr(def);
  // N734: a process that waits for its Entry conditions reads their series too.
  const entry = awaitsEntry(def) ? seriesExprs(def) : [];
  return e || entry.length > 0
    ? planExprs([...(e ? [e] : []), ...entry], inputs.from, inputs.to)
    : [];
}

/**
 * N734: the decision after a day's close reads what a paper run reads at its
 * Entry check time next morning: every bar finished by then, so an index whose
 * daily bar is stamped after 16:00 (the VIX, FNG at 18:00) counts that day.
 */
const ENTRY_READ_AFTER_CLOSE_MS = 4 * 60 * 60 * 1000;

const ZERO = new Decimal(0);
const str = (d: Decimal, places = 4) => d.toDecimalPlaces(places).toString();
const money2 = (d: Decimal) => d.toDecimalPlaces(2).toString();
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);

/** One contract position a block's order opened: a sale, as paper keeps it. */
interface Holding {
  row: ProcessSaleRow;
  sale: ProcessSale & { closes: { kind: SaleCloseKind; contracts: number }[] };
  contract: ContractListEntry;
  /** Contracts still held, signed: − sold, + bought. */
  quantity: number;
  /** Per share, at the fill. */
  openPrice: Decimal;
  /** Net cash in (+) or out (−) so far, fees included, for the row's result. */
  flow: Decimal;
}

type PendingOrder =
  | {
      kind: 'open';
      blockId: string;
      leg: PlannedOrder;
      attempt: number;
      count: number;
      contract: ContractListEntry;
      tried: number;
    }
  | {
      kind: 'close';
      holding: Holding;
      /** Expired for a sold set's day-early close (O293), as on paper. */
      outcome: 'closedEarly' | 'rolled' | 'expired';
      why: string;
    }
  | {
      kind: 'shares';
      blockId: string;
      attempt: number;
      unit: number;
      side: 'buy' | 'sell';
      shares: number;
    };

/** How far from the price (as a fraction) a pick's fetch reaches for neighbouring strikes. */
const NEIGHBOUR_BAND = 0.05;

export async function simulateProcess(input: ProcessSimulationInput): Promise<BacktestResult> {
  const { definition: def, instruments, inputs, data, contracts, bars } = input;
  const proc = def.process;
  const blocks = processBlocks(def);
  const firstLeg = blocks[0]?.leg;
  if (!proc || !firstLeg) throw new Error('An options process needs at least one block');
  const underlyingId = firstLeg.instrumentId;
  const underlyingSymbol = instruments.get(underlyingId)?.symbol ?? 'the underlying';
  const units = proc.units;
  const schedule = normalSchedule(def.entry.schedule ?? WHEEL_DEFAULTS.schedule);
  const slipPct = input.slippagePct;
  const shareSlip = new Decimal(inputs.slippageBps).div(10_000);
  const perShare = new Decimal(inputs.commissionPerShare);
  const minCommission = new Decimal(inputs.commissionMin);
  const fee = (qty: number) =>
    perShare.isZero() && minCommission.isZero()
      ? ZERO
      : Decimal.max(new Decimal(qty).times(perShare), minCommission);
  const initial = new Decimal(inputs.initialCapital);

  const warnings = new Map<string, { message: string; count: number }>();
  const warn = (code: string, message: string) => {
    const w = warnings.get(code);
    if (w) w.count++;
    else warnings.set(code, { message, count: 1 });
  };
  for (const w of data.warnings) warn(`data:${w}`, w);
  // N786 (spec Dec 18 P2-7): option fills moved inside what was possible that day, by why.
  const fillProblems = new Map<OptionFillProblem, number>();
  const saneFill = (
    bar: { open: Decimal; low: Decimal; high: Decimal },
    direction: 'buy' | 'sell',
    contract: { right: 'call' | 'put'; strike: string },
    underlyingOpen: Decimal | undefined,
    /** False for a look ahead (a set's reserve) that is not itself a fill. */
    count = true,
  ): Decimal => {
    const checked = checkOptionFill({
      price: optionFillPrice(bar.open, direction, slipPct),
      direction,
      slippagePct: slipPct,
      bar,
      option: contract,
      underlying: underlyingOpen,
    });
    if (checked.problem && count)
      fillProblems.set(checked.problem, (fillProblems.get(checked.problem) ?? 0) + 1);
    return checked.price;
  };
  warn('options_trade_prices', OPTIONS_BACKTEST_LABEL);
  if (hasSoldSet(def))
    warn(
      'process_sold_set_never_assigned',
      'A sold set closes before expiry and early assignment is not simulated, so a sold set is never assigned in a back test: it ends Expired (closed before expiry) or Closed early',
    );

  const expr = processSeriesExpr(def);
  const underlyingBars = expr ? (data.series.get(seriesKey(expr)) ?? []) : [];
  const days = underlyingBars
    .map((b) => ({ day: nyDate(b.start), bar: b }))
    .filter((x) => x.day >= inputs.from && x.day <= inputs.to);
  if (days.length === 0) warn('no_bars', 'There are no bars in the selected dates');

  // Contract bars by symbol and day.
  const barIndex = new Map<string, Map<string, Bar>>();
  const barOn = (symbol: string, day: string): Bar | undefined => {
    let byDay = barIndex.get(symbol);
    if (!byDay) {
      const list = bars.get(symbol);
      if (!list) return undefined;
      byDay = new Map(list.map((b) => [nyDate(b.start), b]));
      barIndex.set(symbol, byDay);
    }
    return byDay.get(day);
  };
  /** A bar an order can fill on: N664, none when the first 30 minutes had no trade. */
  const fillBarOn = (symbol: string, day: string): Bar | undefined => {
    const b = barOn(symbol, day);
    return b && b.openTraded !== false ? b : undefined;
  };
  const lastClose = (symbol: string, day: string): Decimal | undefined => {
    let close: Decimal | undefined;
    for (const b of bars.get(symbol) ?? []) {
      if (nyDate(b.start) > day) break;
      close = b.close;
    }
    return close;
  };
  /**
   * Unloaded contracts of the asked ones' expiries within NEIGHBOUR_BAND of
   * the price; once that band is loaded and the pick still reaches past it
   * (its strikes hadn't traded yet), the rest of that expiry.
   */
  const neighbours = (instrumentId: string, asked: readonly string[], price: Decimal) => {
    const list = contracts.get(instrumentId) ?? [];
    const wanted = new Set(asked);
    const expiries = new Set(list.filter((c) => wanted.has(c.symbol)).map((c) => c.expiry));
    const lo = price.times(1 - NEIGHBOUR_BAND);
    const hi = price.times(1 + NEIGHBOUR_BAND);
    const unloaded = list.filter(
      (c) => expiries.has(c.expiry) && !bars.has(c.symbol) && !wanted.has(c.symbol),
    );
    const near = unloaded.filter((c) => {
      const k = new Decimal(c.strike);
      return k.gte(lo) && k.lte(hi);
    });
    return (near.length > 0 ? near : unloaded).map((c) => c.symbol);
  };
  /**
   * The contracts a pick on `day` can still take: expiring on or after it, and not
   * already known (from loaded bars) to have had no trade by then. The
   * resolver drops those one at a time; with a year of SPY's chain that cost
   * minutes, so they leave the list first. It picks as before, without the
   * resolver's cap of 50 such contracts per pick.
   */
  const firstTrade = new Map<string, string | null>();
  const tradedBy = (symbol: string, day: string) => {
    let first = firstTrade.get(symbol);
    if (first === undefined) {
      const list = bars.get(symbol);
      if (!list) return true; // not loaded: the resolver asks for it
      first = list[0] ? nyDate(list[0].start) : null;
      firstTrade.set(symbol, first);
    }
    return first !== null && first <= day;
  };
  /** Contracts not yet expired on `day` that had traded by `tradedDay` (N928: the last close). */
  const candidates = (day: string, tradedDay = day): OptionsBacktestData['contracts'] => {
    const out = new Map<string, readonly ContractListEntry[]>();
    for (const [id, list] of contracts)
      out.set(
        id,
        list.filter((c) => c.expiry >= day && tradedBy(c.symbol, tradedDay)),
      );
    return out;
  };
  const optionsData = (day: string): OptionsBacktestData => ({
    contracts: candidates(day),
    bars,
    slippagePct: slipPct,
  });
  /** A contract for a leg on `day`, loading bars the pick needs (point in time, A9). */
  const pick = async (
    order: PlannedOrder,
    price: Decimal,
    day: string,
    expiry?: string,
    floor?: Decimal,
    /** N928: a morning decision sees contract bars up to this day only (the last close). */
    barsUpTo: string = day,
  ) => {
    for (let round = 0; round < 60; round++) {
      const r = pickContract(
        barsUpTo === day
          ? optionsData(day)
          : {
              ...optionsData(day),
              contracts: candidates(day, barsUpTo),
              bars: new BarsUpTo(bars, barsUpTo),
            },
        order,
        { symbol: underlyingSymbol, price },
        day,
        expiry,
        floor,
      );
      if (r.ok || r.code === 'option_contract') return r;
      const asked = [r.symbol, ...(r.more ?? [])].filter((s) => !bars.has(s));
      if (asked.length === 0) return r;
      // One fetch for the asked contract's neighbours too: a pick that hadn't
      // traded yet moves to the next strike, and fetching those one by one
      // made a year's run take hundreds of sequential requests.
      const need = [...new Set([...asked, ...neighbours(order.instrumentId, asked, price)])];
      await input.loadBars(need);
      for (const s of need) if (!bars.has(s)) bars.set(s, []);
      for (const s of need) barIndex.delete(s);
    }
    return { ok: false as const, code: 'option_contract' as const, message: 'No contract found' };
  };

  // P2 (N566): each decision a block's IV gate sat out, and the first day it read a percentile.
  const gateSitOuts: {
    on: string;
    blockId: string;
    unknown: boolean;
    percentile: number | null;
    outside?: 'below' | 'above';
    rolled?: boolean;
  }[] = [];
  let gateFirstKnown: string | null = null;
  /** N805: sets (and single sold options) the block's minimum net credit refused at the fill. */
  const creditSkips: NonNullable<ProcessRunReport['minCredit']>['skips'] = [];

  // The book.
  let cash = initial;
  let shares = 0;
  /** What the shares held cost, in total. */
  let shareCost = ZERO;
  let commission = ZERO;
  let slippage = ZERO;
  const holdings: Holding[] = [];
  const salesRows: ProcessSaleRow[] = [];
  const shareRows: ProcessShareTradeRow[] = [];
  const sales: ProcessSale[] = [];
  const fills: BacktestFill[] = [];
  const equity: EquityPoint[] = [];
  const timeline: ProcessTimelineRow[] = [];
  /** The day being run and its underlying close, for the timeline's marks. */
  let markDay = '';
  let markClose = ZERO;
  /**
   * Sold sets opening at this open, all legs with their fill prices: the set is
   * one order (O292), so a row between its legs' fills carries the whole
   * set's reserve, never a lone short leg's.
   */
  let openingSets = new Map<
    string,
    { legs: Parameters<typeof soldSetReserve>[1][number][]; count: number }
  >();
  /** Sold sets closing at this open: the order releases the reserve from its first leg. */
  let closingSets = new Set<string>();
  const underlyingCloses = new Map(days.map((x) => [x.day, x.bar.close]));
  /** N714: sold sets a leg-only delta close left partly held: their exits read what is left. */
  const legExited = new Set<string>();
  /** N714 (D1): a held contract's delta on `day`, the app's own from its close; never guessed. */
  const deltaOn = (h: Holding, day: string): LegDeltaReading => {
    const words = h.row.words;
    const b = barOn(h.contract.symbol, day);
    const uBar = underlyingCloses.get(day);
    if (!b)
      return { symbol: h.contract.symbol, words, delta: undefined, missing: 'no trade that day' };
    if (!uBar)
      return { symbol: h.contract.symbol, words, delta: undefined, missing: 'no underlying close' };
    const d = appDelta({
      right: h.contract.right,
      strike: h.contract.strike,
      expiry: h.contract.expiry,
      decisionDate: day,
      price: b.close,
      underlyingPrice: uBar,
    });
    return d === undefined
      ? {
          symbol: h.contract.symbol,
          words,
          delta: undefined,
          missing: 'implied volatility could not be solved',
        }
      : { symbol: h.contract.symbol, words, delta: d, source: 'app' };
  };
  const moves: ProcessRunReport['moves'] = [];
  // E1 (N703): the values the engine decided on, recorded as read; nothing reads them back.
  const entryReadings: ProcessEntryReading[] = [];
  const exitChecks: ProcessExitCheck[] = [];
  /** N705: the underlying close each cycle's expiry-day close read, once per cycle. */
  const expiryCloses: ProcessExpiryClose[] = [];
  /** One entry reading per order group, as placed at a decision. */
  const readEntry = (
    blockId: string,
    cycle: number,
    count: number,
    day: string,
    underlyingClose: Decimal,
    legs: readonly {
      leg: PlannedOrder;
      contract: ContractListEntry;
      delta?: number | null | undefined;
    }[],
    reserveEach: Decimal | null,
    ivGate?: ProcessEntryReading['ivGate'],
  ) => {
    entryReadings.push({
      cycle,
      blockId,
      decidedOn: day,
      underlyingClose: str(underlyingClose),
      count,
      reserveEach: reserveEach ? money2(reserveEach) : null,
      legs: legs.map((l) => {
        const close = lastClose(l.contract.symbol, day);
        return {
          legId: l.leg.id,
          symbol: l.contract.symbol,
          side: l.leg.side === 'sell_short' ? ('sold' as const) : ('bought' as const),
          dte: daysBetween(day, l.contract.expiry),
          close: close ? str(close) : null,
          delta: l.delta ?? null,
        };
      }),
      ...(ivGate ? { ivGate } : {}),
    });
  };
  const decisions: ProcessRunReport['decisions'] = [];
  /**
   * N734: units that wait for the Entry conditions start again when they fire
   * (the Entry's own Fire when), checked at each decision a unit waits. Each
   * check is recorded as the rules form records Entry, so a skipped day shows
   * why.
   */
  const entryWait = awaitsEntry(def)
    ? {
        market: new MarketView(
          data.series,
          watchOnlyInstruments(instruments),
          undefined,
          data.options ?? new Map(),
        ),
        recorder: new ConditionRecorder(def.entry.condition, def.entry.trigger),
        trigger: initialTriggerState(),
      }
    : undefined;
  let pending: PendingOrder[] = [];
  let tracks: ProcessTrack[] = startTracks(def, days[0]?.bar.start ?? `${inputs.from}T14:30:00Z`);
  let saleNo = 0;
  let orderCount = 0;
  let lapsed = 0;
  let endedReason: string | undefined;
  /** Shares each Asset order (block, attempt) has moved. */
  const assetMoved = new Map<string, number>();

  const blockOf = (id: string) => blocks.find((b) => b.block.id === id);
  const label = (id: string) => blockName(def, id);
  const firstBlockId = blocks[0]?.block.id ?? '';
  /** The sold set a holding belongs to (PB2), keyed by its block and the set's sale. */
  const soldSetOf = (h: Holding) => {
    const b = blockOf(h.sale.blockId ?? '');
    return b && isSoldSet(b) ? b : undefined;
  };
  const setKey = (blockId: string | null | undefined, attempt: number | null | undefined) =>
    `${blockId ?? ''}|${attempt ?? 0}`;
  const optionSide = (h: Holding, closing: boolean): BacktestFill['side'] =>
    h.quantity < 0 ? (closing ? 'buy_to_cover' : 'sell_short') : closing ? 'sell' : 'buy';

  function recordFill(
    f: Omit<BacktestFill, 'commission' | 'slippage'>,
    fees: Decimal,
    slip: Decimal,
  ) {
    commission = commission.plus(fees);
    slippage = slippage.plus(slip);
    fills.push({ ...f, commission: money2(fees), slippage: money2(slip) });
  }

  /**
   * Cash held against open sold positions, as the decision step earmarks it:
   * short puts outside sold sets at their strikes (wheelCash), and each open
   * sold set at its reserve (soldSetReserve). Part of `cash`, never added to it.
   */
  function reservedNow(): Decimal {
    let reserved = ZERO;
    const seen = new Set<string>();
    for (const h of holdings) {
      if (h.quantity >= 0) continue;
      const b = soldSetOf(h);
      if (!b) {
        if (h.contract.right === 'put')
          reserved = reserved.plus(
            new Decimal(h.contract.strike).times(h.contract.multiplier).times(-h.quantity),
          );
        continue;
      }
      const key = setKey(h.sale.blockId, h.sale.attempt);
      if (seen.has(key)) continue;
      seen.add(key);
      const legs = holdings.filter(
        (x) => x.quantity !== 0 && setKey(x.sale.blockId, x.sale.attempt) === key,
      );
      if (closingSets.has(key)) continue;
      const opening = openingSets.get(key);
      if (opening && legs.length < opening.legs.length) {
        reserved = reserved.plus(
          (soldSetReserve(b, opening.legs, markClose) ?? ZERO).times(opening.count),
        );
        continue;
      }
      const each = soldSetReserve(
        b,
        legs.map((x) => ({
          right: x.contract.right,
          strike: x.contract.strike,
          sign: x.quantity < 0 ? (-1 as const) : (1 as const),
          price: x.openPrice,
        })),
        markClose,
      );
      reserved = reserved.plus((each ?? ZERO).times(Math.abs(legs[0]?.quantity ?? 0)));
    }
    return reserved;
  }

  /**
   * The timeline row for the fill just applied (ADR 0133, N451): taken after
   * the whole book change, with holdings marked as the day's equity point marks them.
   */
  function snapshot(row: Omit<ProcessTimelineRow, 'seq' | 'on' | 'after'>) {
    const held: ProcessTimelineHolding[] = [];
    let value = ZERO;
    let gross = ZERO;
    if (shares !== 0) {
      const v = new Decimal(shares).times(markClose);
      value = value.plus(v);
      gross = gross.plus(v.abs());
      held.push({
        label: `${underlyingSymbol} shares`,
        symbol: underlyingSymbol,
        qty: shares,
        cost: str(shares > 0 ? shareCost.div(shares) : ZERO),
        mark: str(markClose),
        value: money2(v),
      });
    }
    for (const h of holdings) {
      if (h.quantity === 0) continue;
      const mark = lastClose(h.contract.symbol, markDay) ?? h.openPrice;
      const v = mark.times(h.contract.multiplier).times(h.quantity);
      value = value.plus(v);
      gross = gross.plus(v.abs());
      held.push({
        label: h.row.words,
        symbol: h.contract.symbol,
        qty: h.quantity,
        cost: str(h.openPrice),
        mark: str(mark),
        value: money2(v),
      });
    }
    const reserved = reservedNow();
    timeline.push({
      seq: timeline.length + 1,
      on: markDay,
      ...row,
      after: {
        cash: money2(cash),
        reserved: money2(reserved),
        free: money2(cash.minus(reserved)),
        holdings: held,
        equity: money2(cash.plus(value)),
        exposure: money2(gross),
      },
    });
  }
  const dollars = (d: Decimal) => `$${twoDecimalsPlain(d.toNumber())}`;

  /** Closes a holding's contracts at `price` per share for `kind`. */
  function closeHolding(
    h: Holding,
    price: Decimal,
    base: Decimal,
    at: string,
    kind: SaleCloseKind,
    day: string,
    why: string,
  ) {
    const qty = Math.abs(h.quantity);
    if (qty === 0) return;
    const wasShort = h.quantity < 0;
    const m = new Decimal(h.contract.multiplier);
    const fees = fee(qty);
    const value = price.times(m).times(qty);
    // A sold contract is bought back (cash out); a bought one is sold (cash in).
    const flow = h.quantity < 0 ? value.neg() : value;
    cash = cash.plus(flow).minus(fees);
    h.flow = h.flow.plus(flow).minus(fees);
    recordFill(
      {
        time: at,
        cycle: h.sale.attempt ?? 0,
        legId: h.sale.legId ?? h.sale.blockId ?? '',
        legLabel: h.row.legLabel,
        phase: 'exit',
        instrumentId: optionInstrumentId(h.contract.symbol),
        symbol: h.contract.symbol,
        side: optionSide(h, true),
        quantity: String(qty),
        price: str(price),
      },
      fees,
      price.minus(base).abs().times(m).times(qty),
    );
    h.sale.closes.push({ kind, contracts: qty });
    h.quantity = 0;
    h.row.closedOn = day;
    h.row.closePrice = str(price);
    h.row.outcome = kind === 'filled' ? null : kind;
    h.row.closeWhy = why;
    h.row.result = money2(h.flow);
    const reason = kind === 'closedEarly' || kind === 'rolled' ? kind : undefined;
    snapshot({
      kind: kind === 'expired' ? 'expired' : 'close',
      ...(reason ? { reason } : {}),
      block: h.sale.blockId ? label(h.sale.blockId) : null,
      text: price.isZero()
        ? `${why}: ${qty} ${h.row.words}`
        : `${why}: ${wasShort ? 'bought back' : 'sold'} ${qty} ${h.row.words} at ${dollars(price)}`,
      change: {
        label: h.row.words,
        symbol: h.contract.symbol,
        qty: wasShort ? qty : -qty,
        price: str(price),
        cashEffect: money2(flow.minus(fees)),
      },
    });
  }

  // N928: intraday exits on 1-minute bars.
  const intra = input.intraday;
  /** Contracts whose 1-minute bars were asked for, and those that had none. */
  const minutesAsked = new Set<string>();
  const minutesNone = new Set<string>();
  /** Each contract's 1-minute bars of one day, start times in ms. */
  const minuteDays = new Map<string, Map<string, { ms: number[]; bars: OptionMinuteBar[] }>>();
  const MINUTE_MS = 60_000;
  let intradayCloses = 0;

  /** Loads the 1-minute bars of held contracts not asked for yet, from `day` to their expiry. */
  async function ensureMinutes(
    list: readonly { contract: { symbol: string; expiry: string } }[],
    day: string,
  ) {
    if (!intra) return;
    const byTo = new Map<string, string[]>();
    for (const h of list) {
      const s = h.contract.symbol;
      if (minutesAsked.has(s)) continue;
      minutesAsked.add(s);
      const to = h.contract.expiry < inputs.to ? h.contract.expiry : inputs.to;
      byTo.set(to, [...(byTo.get(to) ?? []), s]);
    }
    for (const [to, symbols] of byTo) {
      await intra.loadMinutes(symbols, day, to);
      for (const s of symbols) if (!intra.minutes.get(s)?.length) minutesNone.add(s);
    }
  }

  function minutesOn(symbol: string, day: string) {
    let days = minuteDays.get(symbol);
    if (!days) {
      days = new Map();
      for (const b of intra?.minutes.get(symbol) ?? []) {
        const d = nyDate(b.t);
        const e = days.get(d) ?? { ms: [], bars: [] };
        e.ms.push(Date.parse(b.t));
        e.bars.push(b);
        days.set(d, e);
      }
      minuteDays.set(symbol, days);
    }
    return days.get(day);
  }

  /** The last 1-minute close finished by `at` (ms) on `day`; undefined before the first trade. */
  function minuteCloseAt(symbol: string, day: string, at: number): Decimal | undefined {
    const m = minutesOn(symbol, day);
    if (!m) return undefined;
    let found: OptionMinuteBar | undefined;
    for (let k = 0; k < m.ms.length; k++) {
      if ((m.ms[k] ?? 0) + MINUTE_MS > at) break;
      if ((m.bars[k]?.v ?? 0) > 0) found = m.bars[k];
    }
    return found ? new Decimal(found.c) : undefined;
  }

  /** The first 1-minute bar with a trade starting at or after `at`, within the wait. */
  function nextMinuteTrade(symbol: string, day: string, at: number) {
    const m = minutesOn(symbol, day);
    if (!m) return undefined;
    const until = at + INTRADAY_FILL_WAIT_MINUTES * MINUTE_MS;
    for (let k = 0; k < m.ms.length; k++) {
      const t = m.ms[k] ?? 0;
      const b = m.bars[k];
      if (t < at || !b || b.v <= 0) continue;
      if (t >= until) return undefined;
      return b;
    }
    return undefined;
  }

  /** N928: decisions at the schedule's time, where the underlying's 5-minute bars are given. */
  const entriesIntraday = !!intra?.underlying?.length;
  const underlyingByDay = new Map<string, Bar[]>();
  for (const b of intra?.underlying ?? []) {
    const d = nyDate(b.start);
    underlyingByDay.set(d, [...(underlyingByDay.get(d) ?? []), b]);
  }
  /** The underlying's last 5-minute close by `at` (ms), or the session's first open at the open. */
  function underlyingAt(day: string, at: number): Decimal | undefined {
    const list = underlyingByDay.get(day) ?? [];
    let found: Decimal | undefined;
    for (const b of list) {
      if (Date.parse(b.end) > at) break;
      found = b.close;
    }
    if (found) return found;
    const first = list[0];
    return first && Date.parse(first.start) >= at ? first.open : undefined;
  }
  /** The next 1-minute trade at or after `at`, within the wait, as a bar to fill on. */
  function minuteFillBar(symbol: string, day: string, at: number): Bar | undefined {
    const b = nextMinuteTrade(symbol, day, at);
    if (!b) return undefined;
    const base = new Decimal(b.vw ?? b.c);
    return {
      start: b.t,
      end: new Date(Date.parse(b.t) + MINUTE_MS).toISOString(),
      open: base,
      high: Decimal.max(base, b.h),
      low: Decimal.min(base, b.l),
      close: new Decimal(b.c),
      volume: new Decimal(b.v),
    };
  }
  let lateDecisions = 0;

  /** A fill at a 1-minute bar: its VWAP (else close), plus or minus slippage, inside its range. */
  function minuteFill(b: OptionMinuteBar, h: Holding) {
    const base = new Decimal(b.vw ?? b.c);
    const price = saneFill(
      { open: base, low: new Decimal(b.l), high: new Decimal(b.h) },
      h.quantity < 0 ? 'buy' : 'sell',
      h.contract,
      undefined,
    );
    return { price, base };
  }

  /**
   * N928: every 5 minutes from the open to before the close, each held block's
   * exits (profit target, stop, days before expiry) read the last 1-minute
   * closes; a fired exit closes at the next trade within 30 minutes, a set only
   * when every leg trades in that window. What doesn't fill is checked again at
   * the next check, and at the close as on a daily run.
   */
  async function intradayExits(
    day: string,
    u: Bar,
    closing: ReadonlySet<Holding>,
    /** Checks after `from` and up to `until` (ms); the whole session when absent. */
    from?: number,
    until?: number,
  ) {
    if (!intra) return;
    const singles: Holding[] = [];
    const sets: { key: string; held: Holding[]; exits: ReturnType<typeof positionExits> }[] = [];
    for (const h of holdings) {
      if (h.quantity === 0 || closing.has(h)) continue;
      const b = blockOf(h.sale.blockId ?? '');
      if (!b || isLegSet(b) || positionExits(b.block.exits).length === 0) continue;
      singles.push(h);
    }
    for (const t of tracks) {
      const b = blockOf(t.blockId);
      const open = t.open;
      if (!b || !isLegSet(b) || !open || open.topUp?.length) continue;
      const exits = positionExits(b.block.exits);
      if (!exits.length) continue;
      const held = setHoldings(b, open, legExited.has(setKey(b.block.id, open.attempt)));
      if (!held?.length || held.some((h) => closing.has(h))) continue;
      sets.push({ key: setKey(b.block.id, open.attempt), held, exits });
    }
    await ensureMinutes([...singles, ...sets.flatMap((s) => s.held)], day);
    const usable = (h: Holding) =>
      !minutesNone.has(h.contract.symbol) && !!minutesOn(h.contract.symbol, day);
    const live = singles.filter(usable);
    const liveSets = sets.filter((s) => s.held.every(usable));
    if (!live.length && !liveSets.length) return;
    const openMs = Date.parse(u.start);
    const closeMs = Date.parse(u.end);
    const step = INTRADAY_CHECK_MINUTES * MINUTE_MS;
    for (let at = openMs + step; at < closeMs; at += step) {
      if ((from !== undefined && at <= from) || (until !== undefined && at > until)) continue;
      for (const h of live) {
        if (h.quantity === 0) continue;
        const b = blockOf(h.sale.blockId ?? '');
        if (!b) continue;
        const hit = blockExitDue({
          exits: positionExits(b.block.exits),
          side: h.quantity > 0 ? 'buy' : 'sell',
          openPrice: h.openPrice,
          priceNow: minuteCloseAt(h.contract.symbol, day, at),
          expiry: h.contract.expiry,
          today: day,
        });
        if (!hit) continue;
        const bar = nextMinuteTrade(h.contract.symbol, day, at);
        if (!bar || Date.parse(bar.t) >= closeMs) continue;
        const f = minuteFill(bar, h);
        closeHolding(h, f.price, f.base, bar.t, 'closedEarly', day, exitWhy(hit));
        intradayCloses += 1;
      }
      for (const s of liveSets) {
        if (s.held.some((h) => h.quantity === 0)) continue;
        const pos = setPosition(
          s.held.map((h) => ({
            openPrice: h.openPrice,
            priceNow: minuteCloseAt(h.contract.symbol, day, at),
            sign: h.quantity < 0 ? (-1 as const) : (1 as const),
          })),
        );
        const hit = blockExitDue({
          exits: s.exits,
          side: pos.side,
          openPrice: pos.openPrice,
          priceNow: pos.priceNow,
          expiry: s.held[0]?.contract.expiry ?? day,
          today: day,
        });
        if (!hit) continue;
        const bars = s.held.map((h) => nextMinuteTrade(h.contract.symbol, day, at));
        if (bars.some((b) => !b || Date.parse(b.t) >= closeMs)) continue;
        closingSets.add(s.key);
        s.held.forEach((h, k) => {
          const bar = bars[k] as OptionMinuteBar;
          const f = minuteFill(bar, h);
          closeHolding(h, f.price, f.base, bar.t, 'closedEarly', day, exitWhy(hit));
        });
        closingSets.delete(s.key);
        intradayCloses += 1;
      }
    }
  }

  /** Shares moved at `price` (+ bought, − sold), with the realised result of a sale. */
  function moveShares(
    qty: number,
    price: Decimal,
    base: Decimal,
    at: string,
    day: string,
    kind: ProcessShareTradeRow['kind'],
    blockId: string | null,
    attempt: number,
    fees: Decimal,
    text?: string,
  ) {
    let result: Decimal | null = null;
    const cashBefore = cash;
    if (qty > 0) {
      cash = cash.minus(price.times(qty)).minus(fees);
      shareCost = shareCost.plus(price.times(qty));
      shares += qty;
    } else {
      const sold = -qty;
      const avg = shares > 0 ? shareCost.div(shares) : ZERO;
      cash = cash.plus(price.times(sold)).minus(fees);
      result = price.minus(avg).times(sold).minus(fees);
      shareCost = shareCost.minus(avg.times(sold));
      shares -= sold;
      if (shares <= 0) {
        shares = Math.max(shares, 0);
        shareCost = ZERO;
      }
    }
    recordFill(
      {
        time: at,
        cycle: attempt,
        legId: blockId ?? 'assignment',
        legLabel: blockId ? label(blockId) : 'Assignment',
        phase: kind === 'asset_buy' || kind === 'asset_sell' ? 'entry' : 'flatten',
        instrumentId: underlyingId,
        symbol: underlyingSymbol,
        side: qty > 0 ? 'buy' : 'sell',
        quantity: String(Math.abs(qty)),
        price: str(price),
      },
      fees,
      price.minus(base).abs().times(Math.abs(qty)),
    );
    shareRows.push({
      on: day,
      blockId,
      block: blockId ? label(blockId) : null,
      kind,
      shares: qty,
      price: str(price),
      result: result ? money2(result) : null,
    });
    snapshot({
      kind,
      block: blockId ? label(blockId) : null,
      text:
        text ??
        `${qty > 0 ? 'Bought' : 'Sold'} ${Math.abs(qty)} ${underlyingSymbol} shares at ${dollars(price)}`,
      change: {
        label: `${underlyingSymbol} shares`,
        symbol: underlyingSymbol,
        qty,
        price: str(price),
        cashEffect: money2(cash.minus(cashBefore)),
      },
    });
  }

  for (let i = 0; i < days.length; i++) {
    const { day, bar: u } = days[i] as { day: string; bar: Bar };
    /** N805: what the fills refused this morning; the day's Why lines, decided or not. */
    const morning: string[] = [];
    markDay = day;
    markClose = u.close;
    const openAt = u.start;
    const closeAt = u.end;

    // 3. Each unit's outcome moves it (§3).
    const working = (legId: string, attempt: number) =>
      pending.some((o) => o.kind === 'open' && o.leg.id === legId && o.attempt === attempt) ||
      pending.some((o) => o.kind === 'shares' && o.blockId === legId && o.attempt === attempt);
    const assetFilled = (blockId: string, attempt: number) =>
      assetMoved.get(`${blockId}|${attempt}`) ?? 0;
    const record = (list: readonly ProcessMove[]) => {
      for (const m of list) moves.push({ on: day, unit: m.unit, text: moveWords(def, m, units) });
    };
    const resolveAt = (at: string) => {
      if (endedReason) return;
      const r = resolveTracks({ def, tracks, sales, working, assetFilled, at });
      tracks = r.tracks;
      record(r.moves);
      // N734: a cycle closed into a wait: "once per cycle" may fire again.
      if (entryWait && r.moves.some((m) => m.awaitEntry)) rearmEntryTrigger(entryWait.trigger);
      if (tracks.length > 0 && tracks.every((t) => t.ended)) endedReason = endWords(r.moves);
    };

    // 4. The decision (G2 on daily bars, D1): `dataDay`'s closes and chain, the
    // underlying at `price`, read at `at` (N928: the schedule time of an intraday run).
    const decideAt = async (dataDay: string, price: Decimal, when: string) => {
      const why: string[] = [...morning];
      // Rolls (N405, C3): the buy-back and the new contract go at the same open.
      let buyBack = ZERO;
      const rolling = new Set<Holding>();
      for (const h of holdings) {
        if (h.quantity === 0) continue;
        const b = blockOf(h.sale.blockId ?? '');
        const rollDays = blockRollDays(b?.block);
        if (!b || rollDays === undefined || isLegSet(b)) continue;
        const due =
          h.quantity < 0
            ? wheelRollDue({
                days: rollDays,
                contract: h.contract,
                underlyingPrice: price,
                today: day,
              })
            : daysBetween(day, h.contract.expiry) <= rollDays;
        if (!due) continue;
        rolling.add(h);
        pending.push({
          kind: 'close',
          holding: h,
          outcome: 'rolled',
          why: `Rolled ${rollDays} days before expiry`,
        });
        const close = lastClose(h.contract.symbol, dataDay) ?? ZERO;
        if (h.quantity < 0)
          buyBack = buyBack.plus(
            optionFillPrice(close, 'buy', slipPct).times(h.contract.multiplier).times(-h.quantity),
          );
      }
      // Sets roll whole, on their days (D3); a sold set only while every
      // short leg is out of the money (O296).
      for (const t of tracks) {
        const b = blockOf(t.blockId);
        const open = t.open;
        const rollDays = blockRollDays(b?.block);
        if (!b || !isLegSet(b) || !open || rollDays === undefined || open.topUp?.length) continue;
        const held = setHoldings(b, open);
        if (!held || held.some((h) => rolling.has(h))) continue;
        if (daysBetween(day, held[0]?.contract.expiry ?? day) > rollDays) continue;
        if (
          isSoldSet(b) &&
          !held
            .filter((h) => h.quantity < 0)
            .every((h) =>
              wheelRollDue({
                days: rollDays,
                contract: h.contract,
                underlyingPrice: price,
                today: day,
              }),
            )
        )
          continue;
        for (const h of held) {
          rolling.add(h);
          pending.push({
            kind: 'close',
            holding: h,
            outcome: 'rolled',
            why: `Rolled ${rollDays} days before expiry`,
          });
        }
      }
      // R-a (N717): blocks whose units rolled out this decision, so a gate
      // that refuses the replacement says it followed the roll.
      const rolledBlocks = new Set([...rolling].map((h) => h.sale.blockId ?? ''));
      /** N720: each block's IV gate reading this decision, where it passed. */
      const gatePassed = new Map<string, NonNullable<ProcessEntryReading['ivGate']>>();
      if (rolling.size > 0) {
        // The rolled units are free to open again: their positions read as rolled now.
        const freed = new Set([...rolling].map((h) => `${h.sale.legId}|${h.sale.attempt}`));
        tracks = tracks.map((t) => {
          if (!t.open) return t;
          const b = blockOf(t.blockId);
          const ids = b ? blockLegIds(b.block) : [t.blockId];
          const placed = ids.map((id) => {
            const p = t.open?.legs?.[id] ?? { attempt: t.open?.attempt ?? 0 };
            return `${id}|${p.attempt}`;
          });
          return placed.some((k) => freed.has(k)) ? { ...t, open: undefined } : t;
        });
      }

      // B3: an Asset Sell with nothing to sell completes now.
      const empty = completeEmptySells({ def, tracks, at: when });
      if (empty.moves.length > 0) {
        tracks = empty.tracks;
        why.push(...empty.why);
        record(empty.moves);
        if (tracks.every((t) => t.ended)) endedReason = endWords(empty.moves);
      }

      // N734: units waiting for the Entry conditions start again at Block 1 when they fire.
      let entryRow: ReturnType<ConditionRecorder['record']> | undefined;
      // A decision with no unit waiting still counts toward the Entry cooldown (bars since it fired).
      if (!endedReason && entryWait && waitingTracks(tracks).length === 0)
        entryWait.trigger.evaluations = (entryWait.trigger.evaluations ?? 0) + 1;
      if (!endedReason && entryWait && waitingTracks(tracks).length > 0) {
        const readAt = Date.parse(when) + (when === closeAt ? ENTRY_READ_AFTER_CLOSE_MS : 0);
        if (readAt > entryWait.market.time) entryWait.market.advance(readAt);
        const before = { ...entryWait.trigger };
        const row = entryWait.recorder.record(when, entryWait.market);
        const fired = stepTrigger(
          entryWait.trigger,
          row.truth === null ? undefined : row.truth,
          Date.parse(when),
          def.entry.trigger,
        );
        const who = units > 1 ? 'the waiting units' : 'the run';
        const read = entryCheckWords(
          def.entry.condition,
          row.checks,
          (id: string) => instruments.get(id)?.symbol,
        ).map((l) => `Entry check: ${l}`);
        if (fired) {
          entryWait.recorder.markFired(row, 'fired');
          entryRow = row;
          tracks = releaseWaiting(tracks);
          why.push(...read, `Entry conditions qualified, so ${who} starts ${label(firstBlockId)}`);
        } else {
          if (row.truth === true)
            row.outcome = whyNotFired(before, entryWait.trigger, 0, def.entry.trigger);
          why.push(
            ...read,
            row.truth === true
              ? `Entry conditions held but did not fire (${row.outcome?.replace(/_/g, ' ')}), so ${who} keeps waiting`
              : row.truth === false
                ? `Entry conditions not met, so ${who} keeps waiting`
                : `Entry conditions could not be read (a value was missing), so ${who} keeps waiting`,
          );
        }
      }

      if (!endedReason) {
        // A sold set's short legs are its own: its reserve stands for them (N435).
        const shortPuts = holdings.filter(
          (h) => h.quantity < 0 && h.contract.right === 'put' && !rolling.has(h) && !soldSetOf(h),
        );
        const shortCalls = holdings
          .filter(
            (h) =>
              h.quantity < 0 && h.contract.right === 'call' && !rolling.has(h) && !soldSetOf(h),
          )
          .reduce((n, h) => n - h.quantity, 0);
        // G3 (N435): each open sold set keeps its reserve until it closes.
        let setsReserved = ZERO;
        const reservedSets = new Set<string>();
        for (const h of holdings) {
          const b = soldSetOf(h);
          const key = setKey(h.sale.blockId, h.sale.attempt);
          if (!b || h.quantity === 0 || rolling.has(h) || reservedSets.has(key)) continue;
          reservedSets.add(key);
          const legs = holdings.filter(
            (x) => x.quantity !== 0 && setKey(x.sale.blockId, x.sale.attempt) === key,
          );
          const each = soldSetReserve(
            b,
            legs.map((x) => ({
              right: x.contract.right,
              strike: x.contract.strike,
              sign: x.quantity < 0 ? (-1 as const) : (1 as const),
              price: x.openPrice,
            })),
            price,
          );
          setsReserved = setsReserved.plus((each ?? ZERO).times(Math.abs(legs[0]?.quantity ?? 0)));
        }
        const putsOpen = shortPuts.reduce((n, h) => n - h.quantity, 0);
        let available = wheelCash({
          startingCapital: 0,
          bookCash: cash,
          openShortPuts: shortPuts.map((h) => ({
            strike: h.contract.strike,
            contracts: -h.quantity,
            multiplier: h.contract.multiplier,
          })),
          workingCash: buyBack.plus(setsReserved),
        });
        const placeOpen = (
          b: BlockWithLeg,
          leg: PlannedOrder,
          contract: ContractListEntry,
          count: number,
          attempt: number,
        ) => {
          pending.push({
            kind: 'open',
            blockId: b.block.id,
            leg,
            attempt,
            count,
            contract,
            tried: 0,
          });
          orderCount += 1;
        };

        // D4 (amendment): a set's legs that didn't fill go again on the held legs' expiry.
        for (const b of blocks.filter((x) => isLegSet(x) && !isSoldSet(x))) {
          const short = tracks.filter((t) => t.blockId === b.block.id && t.open?.topUp?.length);
          for (const leg of b.legs) {
            const waiting = short.filter((t) => t.open?.topUp?.includes(leg.id));
            const open = waiting[0]?.open;
            if (!open || !leg.option) continue;
            const held = setHoldings(b, open, true)?.find((h) => h.quantity !== 0);
            const p = await pick(leg, price, day, held?.contract.expiry, undefined, dataDay);
            if (!p.ok) {
              why.push(`${label(b.block.id)}: a leg to top up: ${p.message}`);
              continue;
            }
            const close = lastClose(p.contract.symbol, dataDay);
            if (!close) continue;
            const cost = optionFillPrice(close, 'buy', slipPct)
              .times(p.contract.multiplier)
              .times(waiting.length);
            available = available.minus(cost);
            saleNo += 1;
            placeOpen(b, leg, p.contract, waiting.length, saleNo);
            readEntry(
              b.block.id,
              saleNo,
              waiting.length,
              day,
              price,
              [{ leg, contract: p.contract, delta: p.delta }],
              null,
            );
            waiting.forEach((t, slot) => {
              const o = t.open;
              if (!o) return;
              t.open = {
                ...o,
                legs: { ...o.legs, [leg.id]: { attempt: saleNo, slot } },
                topUp: o.topUp?.filter((id) => id !== leg.id),
              };
            });
          }
        }

        // The book, each block's contract, the sizes (§5, C4).
        const lotsFree = Math.floor(shares / 100);
        const floor = wheelStrikeFloor({ costFloor: true, sharesHeld: shares, shareCost });
        const wanting = (blockId: string) =>
          tracks.filter((t) => !t.ended && !t.open && !t.waiting && t.blockId === blockId);
        const wants: BlockWant[] = [];
        const picks = new Map<
          string,
          { leg: PlannedOrder; contract: ContractListEntry; delta?: number | null | undefined }[]
        >();
        const reserves = new Map<string, Decimal>();
        for (const b of blocks) {
          const action = blockAction(b.leg);
          const spec = b.leg?.option;
          const n = wanting(b.block.id).length;
          if (!action || !spec || !b.leg || n === 0 || isAssetBlock(b)) continue;
          // P2 (N566): the IV gate reads the latest stored signal at this close (D5).
          if (b.block.ivGate) {
            const reading = ivGateCheck(
              b.block.ivGate,
              signalAt(data.options?.get(underlyingId), Date.parse(when), (ms) =>
                nyDate(new Date(ms)),
              ),
              underlyingSymbol,
            );
            if (!reading.unknown) gateFirstKnown ??= day;
            if (!reading.pass) {
              const rolled = rolledBlocks.has(b.block.id);
              why.push(
                rolled
                  ? `${label(b.block.id)}: rolled out; the replacement ${reading.words}`
                  : `${label(b.block.id)}: ${reading.words}`,
              );
              gateSitOuts.push({
                on: day,
                blockId: b.block.id,
                unknown: reading.unknown,
                percentile: reading.percentile,
                ...(reading.outside ? { outside: reading.outside } : {}),
                ...(rolled ? { rolled: true } : {}),
              });
              continue;
            }
            // N720: the reading the entry passed on, kept with its entry record.
            if (reading.percentile !== null && reading.asOf)
              gatePassed.set(b.block.id, {
                percentile: reading.percentile,
                asOf: reading.asOf,
                range: ivGateRange(b.block.ivGate),
                ...(rolledBlocks.has(b.block.id) ? { rolled: true } : {}),
              });
          }
          const title = label(b.block.id).replace(/^Block \d+ \((.*)\)$/, '$1');
          const sold = isSoldSet(b);
          const room =
            action.side === 'buy' || sold
              ? n
              : action.right === 'call'
                ? lotsFree - shortCalls
                : units - lotsFree - putsOpen;
          let at: Decimal.Value | undefined;
          if (room > 0) {
            const costFloor =
              action.side === 'sell' && action.right === 'call' && b.block.costFloor;
            const first = await pick(
              b.leg,
              price,
              day,
              undefined,
              costFloor ? floor : undefined,
              dataDay,
            );
            if (!first.ok) why.push(`${label(b.block.id)}: ${first.message}`);
            else {
              const legs: {
                leg: PlannedOrder;
                contract: ContractListEntry;
                delta?: number | null | undefined;
              }[] = [{ leg: b.leg, contract: first.contract, delta: first.delta }];
              let ok = true;
              for (const other of b.legs.slice(1)) {
                const p2 = await pick(other, price, day, first.contract.expiry, undefined, dataDay);
                if (!p2.ok) {
                  why.push(`${label(b.block.id)}: ${p2.message}`);
                  ok = false;
                  break;
                }
                legs.push({ leg: other, contract: p2.contract, delta: p2.delta });
              }
              if (ok && new Set(legs.map((l) => l.contract.symbol)).size < legs.length) {
                why.push(
                  `${label(b.block.id)}: nothing was opened: the legs resolved to the same contract`,
                );
                ok = false;
              }
              if (ok && sold) {
                // A sold set reserves its width, read on its legs as picked (N435).
                const priced = legs.map((l) => {
                  const close = lastClose(l.contract.symbol, dataDay);
                  return {
                    right: l.contract.right,
                    strike: l.contract.strike,
                    sign: l.leg.side === 'sell_short' ? (-1 as const) : (1 as const),
                    price: close,
                  };
                });
                if (priced.some((x) => !x.price))
                  why.push(`${label(b.block.id)}: no price for a leg on ${dataDay}`);
                else {
                  const reserve = soldSetReserve(
                    b,
                    priced.map((x) => ({ ...x, price: x.price as Decimal })),
                    price,
                  );
                  if (reserve) {
                    picks.set(b.block.id, legs);
                    reserves.set(b.block.id, reserve);
                    at = reserve.div(100).toString();
                  } else
                    why.push(
                      `${label(b.block.id)}: no set was sold: its legs as picked have no limit to their loss`,
                    );
                }
              } else if (ok) {
                picks.set(b.block.id, legs);
                if (action.side === 'sell')
                  at = action.right === 'put' ? first.contract.strike : '0';
                else {
                  let total: Decimal | undefined = ZERO;
                  for (const l of legs) {
                    const close = lastClose(l.contract.symbol, dataDay);
                    total =
                      close && total
                        ? total.plus(optionFillPrice(close, 'buy', slipPct))
                        : undefined;
                  }
                  at = total?.toString();
                  if (!total) why.push(`${label(b.block.id)}: no price for a leg on ${dataDay}`);
                }
              }
            }
          }
          wants.push({
            blockId: b.block.id,
            index: b.index,
            title,
            action,
            wanting: n,
            price: at,
            ...(sold ? { reserve: true } : {}),
            covered:
              action.side === 'sell' && action.right === 'call'
                ? wanting(b.block.id).filter((t) => (t.lots ?? 0) > 0).length
                : undefined,
          });
        }
        const sizing = sizeProcess({
          units,
          sharesHeld: shares,
          callsOpen: shortCalls,
          putsOpen,
          cashAvailable: Decimal.max(ZERO, available),
          wants,
        });
        why.push(...sizing.why);

        // B2: Asset blocks, sells then buys, bounded by the book.
        const assetWants: AssetWant[] = [];
        for (const b of blocks) {
          const side = assetSide(b);
          if (!side) continue;
          const list = tracks
            .filter((t) => !t.ended && !t.waiting && t.blockId === b.block.id)
            .sort((x, y) => Date.parse(x.since) - Date.parse(y.since) || x.unit - y.unit)
            .flatMap((t) => {
              const o = t.open;
              if (o?.asset && o.attempt === 0)
                return [{ unit: t.unit, shares: o.asset.shares - o.asset.done }];
              if (o) return [];
              return [{ unit: t.unit, shares: side === 'sell' ? (t.lots ?? 0) * 100 : 100 }];
            });
          if (list.length === 0) continue;
          assetWants.push({
            blockId: b.block.id,
            index: b.index,
            title: label(b.block.id).replace(/^Block \d+ \((.*)\)$/, '$1'),
            side,
            units: list,
          });
        }
        const assetSizing =
          assetWants.length > 0
            ? sizeAssets({
                sharesHeld: shares,
                callsOpen: shortCalls,
                cashAvailable: sizing.cashLeft,
                price,
                wants: assetWants,
                units,
              })
            : undefined;
        why.push(...(assetSizing?.why ?? []));

        // The orders, for the block's units in order (C1-A).
        const rank = (w: BlockWant) =>
          w.action.side === 'sell' ? (w.action.right === 'call' ? 0 : 1) : 2;
        for (const w of [...wants].sort((a, b) => rank(a) - rank(b) || a.index - b.index)) {
          const count = sizing.sizes.get(w.blockId) ?? 0;
          const legs = picks.get(w.blockId);
          const b = blockOf(w.blockId);
          if (count <= 0 || !legs || !b) continue;
          saleNo += 1;
          for (const l of legs) placeOpen(b, l.leg, l.contract, count, saleNo);
          readEntry(
            w.blockId,
            saleNo,
            count,
            day,
            price,
            legs,
            reserves.get(w.blockId) ?? null,
            gatePassed.get(w.blockId),
          );
          // N734: the check that started the cycle is its Entry's Why.
          if (entryRow && entryRow.cycle === undefined && w.blockId === firstBlockId)
            entryRow.cycle = saleNo;
          wanting(w.blockId)
            .slice(0, count)
            .forEach((t, slot) => {
              t.open = { attempt: saleNo, slot };
            });
        }
        for (const o of assetSizing?.orders ?? []) {
          const side = assetSide(blockOf(o.blockId) as BlockWithLeg);
          const t = tracks.find((x) => x.unit === o.unit);
          if (!side || !t) continue;
          saleNo += 1;
          pending.push({
            kind: 'shares',
            blockId: o.blockId,
            attempt: saleNo,
            unit: o.unit,
            side,
            shares: o.shares,
          });
          orderCount += 1;
          const prior = t.open?.asset;
          t.open = {
            attempt: saleNo,
            slot: 0,
            asset: prior ? { ...prior } : { shares: o.shares, done: 0 },
          };
        }
        if (why.length > 0) decisions.push({ on: day, why });
        morning.length = 0;
      }
    };

    /**
     * A. The open: pending orders fill on `fill`'s bars. N928: also at the
     * decision time of an intraday run, on 1-minute trades.
     */
    const fillOrders = (fill: {
      bar: (symbol: string) => Bar | undefined;
      underlying: Decimal | undefined;
      shareBase: Decimal;
      shareAt: string;
      /** Fill times are each bar's start (1-minute fills), not the open. */
      timed: boolean;
      waitDays: number;
      lapsed: string;
    }) => {
      // A. The open: orders decided at an earlier close fill now. A sold set
      // opens and closes as one order (O292): if any leg has no trade today,
      // every leg of it waits.
      const waitingSets = new Set<string>();
      for (const o of pending) {
        if (o.kind === 'open') {
          const b = blockOf(o.blockId);
          if (b && isSoldSet(b) && !fill.bar(o.contract.symbol))
            waitingSets.add(setKey(o.blockId, o.attempt));
        } else if (o.kind === 'close' && soldSetOf(o.holding)) {
          if (!fill.bar(o.holding.contract.symbol))
            waitingSets.add(`close:${setKey(o.holding.sale.blockId, o.holding.sale.attempt)}`);
        }
      }
      openingSets = new Map();
      closingSets = new Set();
      for (const o of pending) {
        if (o.kind === 'close' && soldSetOf(o.holding) && o.holding.quantity !== 0) {
          const key = setKey(o.holding.sale.blockId, o.holding.sale.attempt);
          if (!waitingSets.has(`close:${key}`) && fill.bar(o.holding.contract.symbol))
            closingSets.add(key);
        }
        if (o.kind !== 'open') continue;
        const b = blockOf(o.blockId);
        const bar = fill.bar(o.contract.symbol);
        const key = setKey(o.blockId, o.attempt);
        if (!b || !isSoldSet(b) || !bar || waitingSets.has(key)) continue;
        const sold = o.leg.side === 'sell_short';
        const set = openingSets.get(key) ?? { legs: [], count: o.count };
        set.legs.push({
          right: o.contract.right,
          strike: o.contract.strike,
          sign: sold ? -1 : 1,
          price: saneFill(bar, sold ? 'sell' : 'buy', o.contract, fill.underlying, false),
        });
        openingSets.set(key, set);
      }
      // N805 (ADR 0219, Yong's D1): a sold set whose block sets a minimum net
      // credit is judged on the set's own fill prices this morning, as a limit at
      // that credit would be. Under it, nothing of the set fills: the day is
      // recorded with its net, and the block decides again at today's close.
      const creditRefused = new Set<string>();
      for (const [key, set] of openingSets) {
        const o = pending.find((x) => x.kind === 'open' && setKey(x.blockId, x.attempt) === key);
        const b = o?.kind === 'open' ? blockOf(o.blockId) : undefined;
        const minCredit = b?.block.minCredit;
        if (!b || minCredit === undefined) continue;
        const reading = netCreditCheck({
          minCredit,
          netPerShare: set.legs.reduce(
            (sum, l) => sum.minus(new Decimal(l.price).times(l.sign)),
            ZERO,
          ),
          basis: 'at its fill prices',
        });
        if (reading.pass) continue;
        creditRefused.add(key);
        morning.push(`${label(b.block.id)}: nothing was opened: ${reading.words}`);
        creditSkips.push({
          on: day,
          blockId: b.block.id,
          net: money2(reading.net),
          minCredit: money2(reading.min),
        });
      }
      for (const key of creditRefused) openingSets.delete(key);
      const still: PendingOrder[] = [];
      for (const o of pending) {
        if (o.kind === 'shares') {
          const base = fill.shareBase;
          const price =
            o.side === 'buy'
              ? base.times(shareSlip.plus(1))
              : base.times(new Decimal(1).minus(shareSlip));
          const qty = o.side === 'buy' ? o.shares : -o.shares;
          moveShares(
            qty,
            price,
            base,
            fill.shareAt,
            day,
            o.side === 'buy' ? 'asset_buy' : 'asset_sell',
            o.blockId,
            o.attempt,
            fee(o.shares),
          );
          const key = `${o.blockId}|${o.attempt}`;
          assetMoved.set(key, (assetMoved.get(key) ?? 0) + o.shares);
          continue;
        }
        if (o.kind === 'close') {
          const together = waitingSets.has(
            `close:${setKey(o.holding.sale.blockId, o.holding.sale.attempt)}`,
          );
          const b = together ? undefined : fill.bar(o.holding.contract.symbol);
          if (o.holding.quantity === 0) continue;
          if (!b) {
            still.push(o);
            continue;
          }
          const dir = o.holding.quantity < 0 ? 'buy' : 'sell';
          closeHolding(
            o.holding,
            saneFill(b, dir, o.holding.contract, fill.underlying),
            b.open,
            fill.timed ? b.start : openAt,
            o.outcome,
            day,
            o.why,
          );
          continue;
        }
        // N805: a set refused on its minimum credit is dropped, as a lapsed order is.
        if (creditRefused.has(setKey(o.blockId, o.attempt))) continue;
        const b = waitingSets.has(setKey(o.blockId, o.attempt))
          ? undefined
          : fill.bar(o.contract.symbol);
        if (!b) {
          o.tried += 1;
          if (o.tried >= fill.waitDays) {
            lapsed += 1;
            warn('process_order_lapsed', fill.lapsed);
          } else still.push(o);
          continue;
        }
        const sold = o.leg.side === 'sell_short';
        // N805: a single sold option's minimum credit, on its own fill price.
        const own = blockOf(o.blockId);
        const ownMin = own && isSingleSoldOption(own) ? own.block.minCredit : undefined;
        if (sold && ownMin !== undefined) {
          const reading = netCreditCheck({
            minCredit: ownMin,
            netPerShare: saneFill(b, 'sell', o.contract, fill.underlying, false),
            multiplier: o.contract.multiplier,
            basis: 'at its fill price',
          });
          if (!reading.pass) {
            morning.push(`${label(o.blockId)}: nothing was opened: ${reading.words}`);
            creditSkips.push({
              on: day,
              blockId: o.blockId,
              net: money2(reading.net),
              minCredit: money2(reading.min),
            });
            continue;
          }
        }
        const price = saneFill(b, sold ? 'sell' : 'buy', o.contract, fill.underlying);
        const m = new Decimal(o.contract.multiplier);
        const fees = fee(o.count);
        const value = price.times(m).times(o.count);
        cash = sold ? cash.plus(value).minus(fees) : cash.minus(value).minus(fees);
        const b0 = blockOf(o.blockId);
        const row: ProcessSaleRow = {
          blockId: o.blockId,
          block: label(o.blockId),
          legLabel: o.leg.legLabel ?? (b0 ? label(o.blockId) : o.blockId),
          symbol: o.contract.symbol,
          words: contractInWords({
            underlying: underlyingSymbol,
            strike: o.contract.strike,
            right: o.contract.right,
            expiry: o.contract.expiry,
          }),
          side: sold ? 'sold' : 'bought',
          contracts: o.count,
          openedOn: day,
          openPrice: str(price),
          closedOn: null,
          closePrice: null,
          outcome: null,
          result: null,
        };
        const sale: Holding['sale'] = {
          blockId: o.blockId,
          legId: o.leg.id,
          attempt: o.attempt,
          contracts: o.count,
          closes: [],
        };
        sales.push(sale);
        salesRows.push(row);
        holdings.push({
          row,
          sale,
          contract: o.contract,
          quantity: sold ? -o.count : o.count,
          openPrice: price,
          flow: sold ? value.minus(fees) : value.neg().minus(fees),
        });
        recordFill(
          {
            time: fill.timed ? b.start : openAt,
            cycle: o.attempt,
            legId: o.leg.id,
            legLabel: row.legLabel,
            phase: 'entry',
            instrumentId: optionInstrumentId(o.contract.symbol),
            symbol: o.contract.symbol,
            side: sold ? 'sell_short' : 'buy',
            quantity: String(o.count),
            price: str(price),
          },
          fees,
          price.minus(b.open).abs().times(m).times(o.count),
        );
        snapshot({
          kind: 'open',
          block: label(o.blockId),
          text: `${sold ? 'Sold' : 'Bought'} ${o.count} ${row.words} at ${dollars(price)}`,
          change: {
            label: row.words,
            symbol: o.contract.symbol,
            qty: sold ? -o.count : o.count,
            price: str(price),
            cashEffect: money2(sold ? value.minus(fees) : value.neg().minus(fees)),
          },
        });
      }
      pending = still;
      openingSets = new Map();
      closingSets = new Set();
    };
    fillOrders({
      bar: (symbol) => fillBarOn(symbol, day),
      underlying: u.open,
      shareBase: u.open,
      shareAt: openAt,
      timed: false,
      waitDays: ORDER_WAIT_DAYS,
      lapsed: `An order waited ${ORDER_WAIT_DAYS} trading days for its contract to trade and lapsed; the block decided again`,
    });

    // A2 (N928): intraday exits on 1-minute bars, every 5 minutes until the close;
    // with the underlying's 5-minute bars, the scheduled decision at its own time.
    const closingNow = () =>
      new Set(pending.flatMap((o) => (o.kind === 'close' ? [o.holding] : [])));
    let decideAtClose = true;
    if (intra && entriesIntraday) {
      const due = wheelDecisionTime(def.entry.schedule ?? WHEEL_DEFAULTS.schedule, day);
      const dataDay = i > 0 ? days[i - 1]?.day : undefined;
      const priceThen = due === undefined ? undefined : underlyingAt(day, due);
      if (due !== undefined && dataDay && priceThen) {
        decideAtClose = false;
        await intradayExits(day, u, closingNow(), undefined, due);
        const dueAt = new Date(due).toISOString();
        resolveAt(dueAt);
        const decideNow = !endedReason && isPeriodEnd(schedule.days, day) && pending.length === 0;
        if (decideNow) {
          await decideAt(dataDay, priceThen, dueAt);
          await ensureMinutes(
            pending.flatMap((o) =>
              o.kind === 'open'
                ? [{ contract: o.contract }]
                : o.kind === 'close'
                  ? [{ contract: o.holding.contract }]
                  : [],
            ),
            day,
          );
          if (pending.length > 0)
            fillOrders({
              bar: (symbol) => minuteFillBar(symbol, day, due),
              underlying: undefined,
              shareBase: priceThen,
              shareAt: dueAt,
              timed: true,
              waitDays: 1,
              lapsed: `An order had no trade within ${INTRADAY_FILL_WAIT_MINUTES} minutes of its decision and lapsed; the block decides again at its next scheduled time`,
            });
          // A close that didn't trade (a roll's buy-back) goes at the next open, as on a daily run.
        }
        await intradayExits(day, u, closingNow(), due);
      } else {
        if (isPeriodEnd(schedule.days, day)) lateDecisions += 1;
        await intradayExits(day, u, closingNow());
      }
    } else if (intra) await intradayExits(day, u, closingNow());

    // B. The close. 1. Expiry day (§8.3; D2, D3).
    // A sold set's expiry-day close is one order too (O292).
    for (const h of holdings)
      if (h.quantity !== 0 && h.contract.expiry === day && soldSetOf(h))
        closingSets.add(setKey(h.sale.blockId, h.sale.attempt));
    for (const h of holdings) {
      if (h.quantity === 0 || h.contract.expiry !== day) continue;
      const cycle = h.sale.attempt ?? 0;
      if (!expiryCloses.some((x) => x.cycle === cycle && x.on === day))
        expiryCloses.push({ cycle, on: day, underlyingClose: str(u.close) });
      // An exit or roll still waiting on expiry day gives way to the expiry.
      pending = pending.filter((o) => !(o.kind === 'close' && o.holding === h));
      const m = new Decimal(h.contract.multiplier);
      const setOfH = soldSetOf(h);
      const pin = pinExitOf(
        (setOfH ?? (h.quantity < 0 ? blockOf(h.sale.blockId ?? '') : undefined))?.block.exits,
      );
      if (pin) {
        // N715 (B, D2 (b)): the pin-risk close replaces the expiry-day close.
        // Judged on the expiry day's close (B3): a sold leg in the money, or
        // within the buffer, is bought back at that close; an in-the-money
        // bought leg of the set is sold there too, so it is never exercised;
        // every other leg rides to expiry and expires worthless.
        const sold = h.quantity < 0;
        const due = sold
          ? pinLegDue(h.contract, u.close, pin.bufferPct)
          : intrinsicValue(h.contract, u.close).gt(0);
        if (!due) {
          closeHolding(h, ZERO, ZERO, closeAt, 'expired', day, 'Expired worthless');
          continue;
        }
        const b = barOn(h.contract.symbol, day);
        const base = b ? b.close : intrinsicValue(h.contract, u.close);
        const price = b ? optionFillPrice(b.close, sold ? 'buy' : 'sell', slipPct) : base;
        closeHolding(
          h,
          price,
          base,
          closeAt,
          'expired',
          day,
          sold
            ? `Expiry-day close: ${pinLegWords(h.contract, u.close)} at the close`
            : 'Closed on its expiry day',
        );
        continue;
      }
      if (setOfH) {
        // A sold set closes before expiry (O293), so it is never assigned in a
        // back test (D3): every leg closes at the expiry day's close, or at its
        // value on the underlying's close with no trade that day.
        const b = barOn(h.contract.symbol, day);
        const base = b ? b.close : intrinsicValue(h.contract, u.close);
        const price = b ? optionFillPrice(b.close, h.quantity < 0 ? 'buy' : 'sell', slipPct) : base;
        closeHolding(h, price, base, closeAt, 'expired', day, 'Closed before expiry');
        continue;
      }
      if (h.quantity > 0) {
        const b = barOn(h.contract.symbol, day);
        const base = b ? b.close : intrinsicValue(h.contract, u.close);
        const price = b ? optionFillPrice(b.close, 'sell', slipPct) : base;
        closeHolding(
          h,
          price,
          base,
          closeAt,
          'expired',
          day,
          b ? 'Closed on its expiry day' : 'Settled at its value on expiry',
        );
        continue;
      }
      const qty = -h.quantity;
      const itm = intrinsicValue(h.contract, u.close).gt(0);
      if (!itm) {
        closeHolding(h, ZERO, ZERO, closeAt, 'expired', day, 'Expired worthless');
        continue;
      }
      // Assigned: a put delivers the shares at the strike, a call takes them.
      const strike = new Decimal(h.contract.strike);
      const sharesMoved = m.times(qty).toNumber();
      h.sale.closes.push({ kind: 'assigned', contracts: qty });
      h.quantity = 0;
      h.row.closedOn = day;
      h.row.closePrice = '0';
      h.row.outcome = 'assigned';
      h.row.closeWhy = h.contract.right === 'put' ? 'Assigned' : 'Called away';
      h.row.result = money2(h.flow);
      moveShares(
        h.contract.right === 'put' ? sharesMoved : -sharesMoved,
        strike,
        strike,
        closeAt,
        day,
        h.contract.right === 'put' ? 'assigned' : 'called_away',
        h.sale.blockId,
        h.sale.attempt ?? 0,
        ZERO,
        h.contract.right === 'put'
          ? `Assigned ${qty} ${h.row.words}: bought ${sharesMoved} ${underlyingSymbol} shares at ${dollars(strike)}`
          : `Called away ${qty} ${h.row.words}: sold ${sharesMoved} ${underlyingSymbol} shares at ${dollars(strike)}`,
      );
    }

    closingSets = new Set();

    // 2. Block exits on today's closes (§2, A2): their closes go at the next open.
    const closing = new Set(pending.flatMap((o) => (o.kind === 'close' ? [o.holding] : [])));
    /** E1: what each holding's check fired today. */
    const fired = new Map<Holding, NonNullable<ProcessExitCheck['fired']>>();
    /** N714: the delta exit's readings per cycle today, for its exit check. */
    const deltaRead = new Map<number, LegDeltaReading[]>();
    for (const h of holdings) {
      if (h.quantity === 0 || closing.has(h)) continue;
      const b = blockOf(h.sale.blockId ?? '');
      if (!b || isLegSet(b)) continue;
      const exits = positionExits(b.block.exits);
      const hit = exits.length
        ? blockExitDue({
            exits,
            side: h.quantity > 0 ? 'buy' : 'sell',
            openPrice: h.openPrice,
            priceNow: barOn(h.contract.symbol, day)?.close,
            expiry: h.contract.expiry,
            today: day,
          })
        : undefined;
      if (hit) {
        pending.push({ kind: 'close', holding: h, outcome: 'closedEarly', why: exitWhy(hit) });
        closing.add(h);
        fired.set(h, hit.kind);
        continue;
      }
      // N714 (A): a single sold contract's delta, on today's close.
      const dx = deltaExitOf(b.block.exits);
      if (!dx || h.quantity >= 0) continue;
      const t = deltaTouch(dx, [deltaOn(h, day)]);
      deltaRead.set(h.sale.attempt ?? 0, t?.read ?? []);
      if (!t?.touched.length) continue;
      pending.push({
        kind: 'close',
        holding: h,
        outcome: 'closedEarly',
        why: deltaWhy(dx.delta, t.touched),
      });
      closing.add(h);
      fired.set(h, 'optionDelta');
    }
    // A sold set the session before expiry (O293): a short leg within 2% of
    // the close closes the set at the next open, expiry day's, as Expired.
    for (const t of tracks) {
      const b = blockOf(t.blockId);
      const open = t.open;
      if (!b || !isSoldSet(b) || !open) continue;
      const held = setHoldings(b, open, legExited.has(setKey(b.block.id, open.attempt)));
      const first = held?.[0];
      if (!held || !first || held.some((h) => closing.has(h))) continue;
      if (nextTradingDay(day) !== first.contract.expiry) continue;
      const near = held.find(
        (h) => h.quantity < 0 && shortNearTheMoney(h.contract.strike, u.close),
      );
      if (!near) continue;
      const why = `Closed before expiry: the short ${near.contract.right} at ${near.contract.strike} was within 2% of the price the session before it expires`;
      for (const h of held) {
        pending.push({ kind: 'close', holding: h, outcome: 'expired', why });
        closing.add(h);
        fired.set(h, 'proximity');
      }
    }
    for (const t of tracks) {
      const b = blockOf(t.blockId);
      const open = t.open;
      if (!b || !isLegSet(b) || !open || open.topUp?.length) continue;
      const exits = positionExits(b.block.exits);
      const dx = isSoldSet(b) ? deltaExitOf(b.block.exits) : undefined;
      if (!exits.length && !dx) continue;
      // N714: a set a leg-only delta close left partly held reads what is left.
      const held = setHoldings(b, open, legExited.has(setKey(b.block.id, open.attempt)));
      if (!held || held.length === 0 || held.some((h) => closing.has(h))) continue;
      // A sold set reads the credit captured on all its legs (O296).
      const set = setPosition(
        held.map((h) => ({
          openPrice: h.openPrice,
          priceNow: barOn(h.contract.symbol, day)?.close,
          sign: h.quantity < 0 ? (-1 as const) : (1 as const),
        })),
      );
      const hit = exits.length
        ? blockExitDue({
            exits,
            side: set.side,
            openPrice: set.openPrice,
            priceNow: set.priceNow,
            expiry: held[0]?.contract.expiry ?? day,
            today: day,
          })
        : undefined;
      if (hit) {
        for (const h of held) {
          pending.push({ kind: 'close', holding: h, outcome: 'closedEarly', why: exitWhy(hit) });
          closing.add(h);
          fired.set(h, hit.kind);
        }
        continue;
      }
      // N714 (A): each sold leg's delta on today's close; first fired wins, so
      // only when no exit above fired. Scope: the whole set, or the touched legs.
      if (!dx) continue;
      const shorts = held.filter((h) => h.quantity < 0);
      const touch = deltaTouch(
        dx,
        shorts.map((h) => deltaOn(h, day)),
      );
      deltaRead.set(open.attempt, touch?.read ?? []);
      if (!touch?.touched.length) continue;
      const why = deltaWhy(dx.delta, touch.touched);
      const touched = new Set(touch.touched.map((l) => l.symbol));
      const closes = dx.scope === 'leg' ? held.filter((h) => touched.has(h.contract.symbol)) : held;
      if (dx.scope === 'leg') legExited.add(setKey(b.block.id, open.attempt));
      for (const h of closes) {
        pending.push({ kind: 'close', holding: h, outcome: 'closedEarly', why });
        closing.add(h);
        fired.set(h, 'optionDelta');
      }
    }
    // E1 (N703): each open cycle's check on today's closes, as the exits above read them.
    const byCycle = new Map<number, Holding[]>();
    for (const h of holdings) {
      if (h.quantity === 0) continue;
      const n = h.sale.attempt ?? 0;
      byCycle.set(n, [...(byCycle.get(n) ?? []), h]);
    }
    for (const [cycle, held] of byCycle) {
      const pos = setPosition(
        held.map((h) => ({
          openPrice: h.openPrice,
          priceNow: barOn(h.contract.symbol, day)?.close,
          sign: h.quantity < 0 ? (-1 as const) : (1 as const),
        })),
      );
      let nearest: Decimal | null = null;
      for (const h of held) {
        if (h.quantity >= 0 || !u.close.gt(0)) continue;
        // Signed: + out of the money, − in the money by that much.
        const k = new Decimal(h.contract.strike);
        const pct = (h.contract.right === 'put' ? u.close.minus(k) : k.minus(u.close))
          .div(u.close)
          .times(100);
        if (!nearest || pct.lt(nearest)) nearest = pct;
      }
      exitChecks.push({
        cycle,
        on: day,
        underlyingClose: str(u.close),
        dte: daysBetween(day, held[0]?.contract.expiry ?? day),
        side: pos.side,
        openPrice: str(pos.openPrice),
        priceNow: pos.priceNow ? str(pos.priceNow) : null,
        legs: held.map((h) => {
          const c = barOn(h.contract.symbol, day)?.close;
          return { symbol: h.contract.symbol, close: c ? str(c) : null };
        }),
        shortDistancePct: nearest ? nearest.toDecimalPlaces(2).toString() : null,
        fired: held.map((h) => fired.get(h)).find((f) => f !== undefined) ?? null,
        // N714: only when a delta exit read this cycle today (A2: a skip shows as null + why).
        ...(deltaRead.has(cycle)
          ? {
              deltas: (deltaRead.get(cycle) ?? []).map((l) => ({
                symbol: l.symbol,
                delta: l.delta === undefined ? null : l.delta.toFixed(4),
                source: l.delta === undefined ? null : ('app' as const),
                ...(l.missing ? { missing: l.missing } : {}),
              })),
            }
          : {}),
      });
    }

    resolveAt(closeAt);
    // 4. The decision: scheduled days only, nothing working (N928: an intraday
    // run decided at its schedule time this morning).
    const decide = !endedReason && isPeriodEnd(schedule.days, day) && pending.length === 0;
    if (decide && decideAtClose) await decideAt(day, u.close, closeAt);
    // N805: a refusal on a day with no decision is still that day's record.
    if (morning.length > 0) decisions.push({ on: day, why: [...morning] });

    // C. The day's mark: cash, shares at the close, contracts at their last close.
    let value = ZERO;
    let gross = new Decimal(shares).times(u.close).abs();
    for (const h of holdings) {
      if (h.quantity === 0) continue;
      const v = (lastClose(h.contract.symbol, day) ?? h.openPrice)
        .times(h.contract.multiplier)
        .times(h.quantity);
      value = value.plus(v);
      gross = gross.plus(v.abs());
    }
    const total = cash.plus(new Decimal(shares).times(u.close)).plus(value);
    equity.push({
      time: closeAt,
      equity: money2(total),
      cash: money2(cash),
      grossExposure: money2(gross),
      netExposure: money2(new Decimal(shares).times(u.close).plus(value)),
    });
  }

  // Orders decided at the last close never reach an open.
  if (pending.some((o) => o.kind !== 'close' || o.holding.quantity !== 0))
    warn('process_orders_unsent', 'Orders decided at the last close were not sent: the test ended');
  for (const h of holdings) if (h.quantity !== 0) h.row.result = null;

  const lastDay = days.at(-1)?.day;
  const report: ProcessRunReport = {
    engineVersion: PROCESS_ENGINE_VERSION,
    units,
    blocks: blocks.map((b) => ({ id: b.block.id, name: label(b.block.id) })),
    sales: salesRows,
    shareTrades: shareRows,
    moves,
    decisions,
    endedReason: endedReason ?? null,
    finalTracks: tracks.map((t) => ({
      unit: t.unit,
      blockId: t.blockId,
      ended: t.ended === true,
      lots: t.lots ?? 0,
    })),
    sharesHeld: shares,
    contractsHeld: holdings.filter((h) => h.quantity !== 0).length,
    lapsedOrders: lapsed,
    notApplicable: ['cycles', 'closedCycles', 'winRatePct', 'profitFactor'],
    timeline,
    readings: { entries: entryReadings, checks: exitChecks, expiries: expiryCloses },
    ...(blocks.some((b) => b.block.ivGate)
      ? { ivGate: ivGateSummary(gateSitOuts, gateFirstKnown, days[0]?.day ?? inputs.from) }
      : {}),
    ...(blocks.some((b) => b.block.minCredit !== undefined)
      ? { minCredit: { skips: creditSkips } }
      : {}),
  };
  void lastDay;

  return {
    engineVersion: PROCESS_ENGINE_VERSION,
    dataVersions: data.dataVersions,
    assumptions: [
      ...describeAssumptions(
        { ...inputs, interval: '1d' },
        { auctionOpens: usedAuctionOpens(data.warnings) },
      ).filter(
        (a) =>
          !a.startsWith('Conditions are checked') &&
          !a.startsWith('An Entry condition') &&
          !a.startsWith('Limit orders') &&
          !a.startsWith('Bars do not show') &&
          !a.startsWith('Each fill takes') &&
          !a.startsWith('Short positions pay') &&
          !a.startsWith('Fills and valuation use'),
      ),
      ...soldSetAssumptions(
        def,
        (input.openingVwap ? PROCESS_ASSUMPTIONS_VWAP : PROCESS_ASSUMPTIONS).filter(
          (a) => !(intra && entriesIntraday && a.startsWith('Options process: each scheduled day')),
        ),
      ),
      ...legExitAssumptions(def),
      ...skipNoOpenInterestAssumptions(def),
      ...ivGateAssumptions(report.ivGate),
      ...minCreditAssumptions(report.minCredit),
      ...(entryWait ? [PROCESS_ENTRY_WAIT_ASSUMPTION] : []),
      ...(intra ? [PROCESS_INTRADAY_ASSUMPTION] : []),
      ...(intra && entriesIntraday ? [PROCESS_INTRADAY_ENTRY_ASSUMPTION] : []),
    ],
    sharpeMethod: SHARPE_METHOD,
    metrics: computeMetrics({
      initial,
      equity,
      trades: [],
      orders: orderCount,
      fills: fills.length,
      commission,
      slippage,
      borrow: ZERO,
    }),
    equity,
    trades: [],
    fills,
    contributions: [],
    warnings: (() => {
      const adjusted = [...fillProblems.values()].reduce((a, b) => a + b, 0);
      if (adjusted > 0)
        warnings.set(OPTION_FILL_ADJUSTED_CODE, {
          message: optionFillAdjustedText(fillProblems),
          count: adjusted,
        });
      if (intra && minutesNone.size > 0)
        warnings.set(PROCESS_INTRADAY_DAILY_CODE, {
          message: `${minutesNone.size} contract${minutesNone.size === 1 ? '' : 's'} had no 1-minute bars, so ${minutesNone.size === 1 ? 'its' : 'their'} exits were checked on daily closes`,
          count: minutesNone.size,
        });
      if (lateDecisions > 0)
        warnings.set(PROCESS_INTRADAY_LATE_CODE, {
          message: `${lateDecisions} scheduled day${lateDecisions === 1 ? '' : 's'} had no underlying price at the decision time, so ${lateDecisions === 1 ? 'it was' : 'they were'} decided after the close as on a daily run`,
          count: lateDecisions,
        });
      if (intra)
        warnings.set(PROCESS_INTRADAY_CODE, {
          message: `Intraday (1-minute): ${intradayCloses} exit${intradayCloses === 1 ? '' : 's'} closed during the day at the next 1-minute trade`,
          count: Math.max(1, intradayCloses),
        });
      return [...warnings].map(([code, w]) => ({ code, ...w }));
    })(),
    symbols: {
      [underlyingId]: underlyingSymbol,
      // N734: the Entry conditions' instruments, for their Why lines.
      ...(entryWait
        ? Object.fromEntries(
            seriesExprs(def).flatMap((e) => {
              const sym = instruments.get(e.instrumentId)?.symbol;
              return sym ? [[e.instrumentId, sym]] : [];
            }),
          )
        : {}),
    },
    process: report,
    // N734: each Entry check a waiting unit made, with what every condition read.
    ...(entryWait
      ? {
          conditions: {
            entry: entryWait.recorder.report(),
            exit: new ConditionRecorder(def.exit.condition, def.exit.trigger).report(),
          },
        }
      : {}),
  };

  /** The holdings of a unit's set, leg by leg, or undefined while any leg isn't held. */
  function setHoldings(
    b: BlockWithLeg,
    open: NonNullable<ProcessTrack['open']>,
    any = false,
  ): Holding[] | undefined {
    const out: Holding[] = [];
    for (const legId of blockLegIds(b.block)) {
      const place = open.legs?.[legId] ?? { attempt: open.attempt, slot: open.slot };
      const h = holdings.find(
        (x) => x.sale.legId === legId && x.sale.attempt === place.attempt && x.quantity !== 0,
      );
      if (h) out.push(h);
      else if (!any) return undefined;
    }
    return out;
  }

  function endWords(list: readonly ProcessMove[]): string {
    const last = [...list].reverse().find((m) => !m.toBlockId);
    const where = last ? label(last.fromBlockId) : 'its last block';
    return shares > 0
      ? `The process ended at ${where}; ${shares} ${underlyingSymbol} still held`
      : `The process ended at ${where}`;
  }
}

function exitWhy(hit: BlockExitHit): string {
  if (hit.kind === 'optionStop') {
    const w = optionStopWords(hit);
    return `Stop: ${w.charAt(0).toUpperCase()}${w.slice(1)}`;
  }
  return hit.kind === 'optionTarget'
    ? `Profit target of ${shownPct(hit.pct)}% reached`
    : `Closed ${hit.days} day${hit.days === 1 ? '' : 's'} before expiry`;
}

/** "Delta exit at 0.50: the SPY 640 put's delta reached −0.52 (app)". */
function deltaWhy(at: string, touched: readonly LegDeltaReading[]): string {
  const legs = touched
    .map((l) => `delta ${(l.delta ?? 0).toFixed(2).replace('-', '−')} (app) on the ${l.words}`)
    .join('; ');
  return `Delta exit at ${at}: ${legs}`;
}

/**
 * The Assumptions as the engine books a sold set (missing-exits P1, Yong
 * 2026-12-13; the words the results page has shown for stored runs since
 * N702): a run with a sold set never assigns one, so the assignment bullet
 * says what happens to a set instead, and keeps the single-contract words
 * only when a block sells a contract on its own. Runs without a sold set
 * keep the lines as they were.
 */
export function soldSetAssumptions(def: StrategyDefinition, lines: readonly string[]): string[] {
  if (!hasSoldSet(def)) return [...lines];
  const singles = processBlocks(def).some((b) => isSingleSoldOption(b));
  const out: string[] = [];
  for (const a of lines) {
    if (a.startsWith('On expiry day a sold contract in the money')) {
      if (singles)
        out.push(
          a.replace(/^On expiry day a sold contract/, 'On expiry day a single sold contract'),
        );
      out.push(
        'On expiry day a sold set is never assigned or settled: the engine buys each leg back at its contract’s closing trade plus the options slippage (5%), or at its value on the underlying’s close when the contract did not trade that day',
        'A short leg within 2% of the underlying’s close, either side, the session before expiry closes every leg of its set at the expiry-day open',
      );
      continue;
    }
    if (!singles && a.startsWith('Early assignment is not simulated, so a sold contract')) continue;
    out.push(a);
  }
  return out;
}

/** N714, N715 (B3): the Assumptions lines a run's armed leg exits add. */
export const DELTA_EXIT_ASSUMPTION =
  'The delta exit is judged on each day’s close, on the app’s own delta implied from the contract’s daily close and the underlying’s close (a paper run reads the broker’s delta during the session, else the app’s from the quote); a leg that did not trade that day, or whose implied volatility can’t be solved, is not judged that day and its exit check says so; a close it fires fills at the next open';
export const PIN_EXIT_ASSUMPTION =
  'The expiry-day close of sold legs in the money is judged on the expiry day’s close, not at its set time: a sold leg in the money then (or within its buffer of the strike) is bought back at that close, an in-the-money bought leg of the set is sold there, and the set’s other legs expire worthless instead of being bought back at the close as the line above says';

export function legExitAssumptions(def: StrategyDefinition): string[] {
  const exits = processBlocks(def).flatMap((b) => b.block.exits ?? []);
  return [
    ...(exits.some((e) => e.kind === 'optionDelta') ? [DELTA_EXIT_ASSUMPTION] : []),
    ...(exits.some((e) => e.kind === 'optionPin') ? [PIN_EXIT_ASSUMPTION] : []),
  ];
}

/** Whether a process has a sold leg set, which back tests run from PB2. */
export function hasSoldSet(def: StrategyDefinition): boolean {
  return processBlocks(def).some((b) => isSoldSet(b));
}

/**
 * B1 (N718): a gated run's Assumptions line, so the window the gate could
 * judge is disclosed: the days it read unknown (before the stored IV series,
 * or a row with no percentile), the first day it read one, and the days a
 * known reading fell outside the range. Nothing for a run with no gate.
 */
export function ivGateAssumptions(gate: ProcessRunReport['ivGate']): string[] {
  if (!gate) return [];
  const days = (n: number) => `${n} decision${n === 1 ? '' : 's'}`;
  const first = gate.firstKnown
    ? `it first read a percentile on ${gate.firstKnown}${gate.monthsUnknownAtStart > 0 ? `, ${gate.monthsUnknownAtStart} months after the run's start` : ''}`
    : 'it never read a percentile in this run';
  const above = gate.aboveDays ?? 0;
  const outside =
    gate.belowDays === 0
      ? 'no known reading fell outside the range'
      : above > 0 && above < gate.belowDays
        ? `a known reading fell outside the range on ${days(gate.belowDays)} (${gate.belowDays - above} below, ${above} above)`
        : `a known reading fell outside the range on ${days(gate.belowDays)}`;
  return [
    `The IV percentile gate reads the underlying's stored IV percentile (1 year), known only after 120 days of IV history; a day with no stored row carries the last reading up to 5 trading days, and a stored row with no percentile is unknown. Unknown sits the block out: ${days(gate.unknownDays)} sat out unknown, ${first}; ${outside}.`,
  ];
}

/**
 * N805 (ADR 0219): how a block's minimum net credit is judged in a back test,
 * where there are no quotes: on the set's own fill prices, after slippage, as
 * a limit at that credit would be. Nothing for a run with no such block.
 */
export function minCreditAssumptions(guard: ProcessRunReport['minCredit']): string[] {
  if (!guard) return [];
  const n = guard.skips.length;
  return [
    `A block's minimum net credit is judged on the set's own fill prices, after slippage, as a limit at that credit would be (a paper run judges the mids before sending): when the set nets less, nothing of it fills, the morning is recorded with its net, and the block decides again at that day's close. ${n === 0 ? 'No entry was refused on it in this run' : `${n} entr${n === 1 ? 'y was' : 'ies were'} refused on it in this run`}.`,
  ];
}

/**
 * P2 (N566): what a run's IV gate sat out. `monthsUnknownAtStart` counts the
 * calendar months from the run's first day until the gate first read a
 * percentile, part months counted as the fraction of their days.
 */
export function ivGateSummary(
  sitOuts: readonly NonNullable<ProcessRunReport['ivGate']>['sitOuts'][number][],
  firstKnown: string | null,
  firstDay: string,
): NonNullable<ProcessRunReport['ivGate']> {
  const unknownDays = sitOuts.filter((s) => s.unknown).length;
  // `belowDays` kept its name from the floor-only gate: every known reading outside the range.
  const belowDays = sitOuts.length - unknownDays;
  const aboveDays = sitOuts.filter((s) => s.outside === 'above').length;
  const until = firstKnown ?? sitOuts.at(-1)?.on ?? firstDay;
  const months =
    (Date.parse(`${until}T12:00:00Z`) - Date.parse(`${firstDay}T12:00:00Z`)) /
    (86_400_000 * 30.4375);
  return {
    unknownDays,
    belowDays,
    aboveDays,
    firstKnown,
    monthsUnknownAtStart: Math.max(0, Math.round(months * 10) / 10),
    sitOuts: sitOuts.map((s) => ({ ...s })),
  };
}
