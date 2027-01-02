import { isInverseEtf, isLeveragedEtf, nyDate } from '@tm/domain';
import type { BacktestFill, BacktestTrade } from './results';

/**
 * A back test against the market (N883, ADR 0224): each closed trade beside SPY over the same
 * days, whether the days were good ones, and the whole window beside buying and holding SPY.
 *
 * It reads a finished run's own fills, trades and equity and a benchmark's bars, and changes
 * nothing in the run. Ratios here are plain numbers: they are averages and t values, not money
 * that has to add up.
 */

/** Fewer closed trades than this, or fewer entry months, give no t value. */
export const MARKET_MIN_TRADES = 20;
export const MARKET_MIN_MONTHS = 6;
/** A t value this far from zero is called a difference. */
export const MARKET_CLEAR_T = 2;

/** One bar of a benchmark; prices on the run's own adjustment. */
export interface MarketBar {
  start: string;
  end: string;
  open: number;
  close: number;
}

/** One trade: a cycle from entry to flat, or one holding where the run keeps no cycles. */
export interface MarketTrade {
  /** The one symbol it held; null for a trade in several. */
  symbol: string | null;
  side: 'long' | 'short' | 'mixed';
  entry: string;
  exit: string;
  /** Net return on what was opened, %. */
  returnPct: number;
}

/** A group of trades beside one benchmark. */
export interface MarketAgainst {
  /** The benchmark: a symbol, or `own` for the fund each trade itself held. */
  benchmark: string;
  /** Its mean return over the trades' own windows, %. A short sale counts it sold short. */
  sameDaysPct: number;
  /** The trades' mean return less that, %, and its t clustered by entry month. */
  differencePct: number;
  differenceT: number | null;
  /** Its mean return over every window of the same lengths in the run, %. */
  allWindowsPct: number;
  /** Over the trades' windows less over all windows, %: what the choice of days added. */
  timingPct: number;
  timingT: number | null;
}

export interface MarketFigures {
  trades: number;
  /** Months in which a trade was entered: the draws a t value counts. */
  months: number;
  averageReturnPct: number;
  /** Under 20 trades or 6 months: the figures stand, without t values. */
  tooFew: boolean;
  /** In the order to read them. */
  against: MarketAgainst[];
}

export type MarketPartKey = 'all' | 'long' | 'inverse' | 'short';

export interface MarketPart {
  key: MarketPartKey;
  all: MarketFigures;
  /** Trades entered before the strategy version was saved, and after it. */
  before: MarketFigures | null;
  after: MarketFigures | null;
}

export interface MarketHold {
  netReturnPct: number;
  maxDrawdownPct: number;
}

export interface MarketWindow {
  from: string;
  to: string;
  strategy: MarketHold;
  /** SPY bought at the window's first open with all the capital, at the run's costs. */
  spy: MarketHold;
  /** SPY held at the strategy's own average exposure, the rest in cash that earns nothing. */
  spyAtExposure: MarketHold & { exposurePct: number };
  /** N995: QQQ bought and held the same way as SPY; absent on comparisons made before it. */
  qqq?: MarketHold;
  /** SPY buy and hold in dollars at each day's last bar, for the chart. */
  line?: [day: string, equity: number][];
}

/** One calendar year of entries (N982). */
export interface MarketEdgeYear {
  year: string;
  trades: number;
  averageReturnPct: number;
  /** Less SPY over the same days, % a trade. */
  differencePct: number;
}

/**
 * The edge sheet's remaining figures (discovery value v2 B3, N982): year by year, how much the
 * five best trades carry, return per point of drawdown, and the 2016–2021 block, whose trades
 * may have been looked at when the rules were made. Absent on comparisons made before N982.
 */
export interface MarketEdge {
  /** By the year a trade was entered, all trades with a SPY window. */
  years: MarketEdgeYear[];
  /** The five best trades' returns summed, and every trade's, % points. */
  bestFivePct: number;
  allTradesPct: number;
  /** bestFive / allTrades, %; null when the trades sum to zero or less (no share to give). */
  bestFiveSharePct: number | null;
  /** The window's net return % per point of its deepest fall; null without a fall. */
  returnPerDrawdown: number | null;
  /** SPY bought and held over the window, the same way. */
  spyReturnPerDrawdown: number | null;
  /** Trades entered 2016-01-01 to 2021-12-31: "not confirmed as unseen" (design v2 decision 1). */
  early: MarketFigures | null;
}

/** The block the owner has not confirmed as unseen when the rules were built. */
export const MARKET_EARLY_FROM = '2016-01-01';
export const MARKET_EARLY_TO = '2021-12-31';

export interface MarketComparison {
  version: 1;
  /** The edge sheet's year-by-year and concentration figures (N982). */
  edge?: MarketEdge;
  /** When the strategy version was created: trades entered later are out of sample. */
  versionAt: string;
  /** Null for a run without closed trades, and for options strategies. */
  perTrade: MarketPart[] | null;
  /** Why there is no per-trade half. */
  noPerTrade?: 'options' | 'no_trades';
  /** The leveraged, inverse or volatility funds the trades held. */
  leveraged: string[];
  /** The one symbol the strategy trades: against itself only costs remain, so timing only. */
  timingOnly: string[];
  /** Closed trades left out because a benchmark had no bar for their days. */
  leftOut: number;
  window: MarketWindow;
}

/** What could not be compared, and why, stored in place of the figures. */
export interface MarketUnavailable {
  version: 1;
  unavailable: string;
}

export type StoredMarketComparison = MarketComparison | MarketUnavailable;

export interface MarketComparisonInput {
  trades: readonly BacktestTrade[];
  fills: readonly BacktestFill[];
  initialCapital: number;
  slippageBps: number;
  commissionPerShare: number;
  commissionMin: number;
  netReturnPct: number;
  maxDrawdownPct: number;
  averageExposurePct: number;
  from: string;
  to: string;
  versionAt: string;
  /** Option legs or an options process: the window half only. */
  options: boolean;
  /** Nasdaq-100 members, or only QQQ and funds on it. */
  nasdaq: boolean;
  /** Bars by symbol: SPY always; QQQ and the traded fund where `marketSymbols` names them. */
  bars: ReadonlyMap<string, readonly MarketBar[]>;
}

const NASDAQ_FUNDS = new Set(['QQQ', 'QQQM', 'TQQQ', 'SQQQ', 'QLD', 'QID', 'PSQ']);
const round = (x: number, places = 4) => {
  const r = Number(x.toFixed(places));
  return r === 0 ? 0 : r;
};
const mean = (v: readonly number[]) => v.reduce((a, b) => a + b, 0) / v.length;

/** Whether QQQ is a benchmark for a strategy that held these symbols. */
export const onNasdaq = (symbols: readonly string[]): boolean =>
  symbols.length > 0 && symbols.every((s) => NASDAQ_FUNDS.has(s.toUpperCase()));

/** The run's closed trades: its cycles, or without any (a state machine) each holding. */
export function marketTrades(
  trades: readonly BacktestTrade[],
  fills: readonly BacktestFill[],
): MarketTrade[] {
  const opens = (f: BacktestFill, held: number) => {
    const signed = Number(f.quantity) * (isBuy(f) ? 1 : -1);
    return { signed, opening: held === 0 || Math.sign(held) === Math.sign(signed) };
  };
  if (trades.length > 0) {
    const byCycle = new Map<number, BacktestFill[]>();
    for (const f of fills) byCycle.set(f.cycle, [...(byCycle.get(f.cycle) ?? []), f]);
    return trades.flatMap((t) => {
      const own = byCycle.get(t.cycle) ?? [];
      const first = own[0];
      const last = own.at(-1);
      if (t.status !== 'closed' || !first || !last) return [];
      const held = new Map<string, number>();
      const sides = new Set<'long' | 'short'>();
      let opened = 0;
      for (const f of own) {
        const q = held.get(f.instrumentId) ?? 0;
        const { signed, opening } = opens(f, q);
        if (opening) {
          opened += Number(f.quantity) * Number(f.price);
          sides.add(signed > 0 ? 'long' : 'short');
        }
        held.set(f.instrumentId, settle(q + signed));
      }
      if (opened <= 0) return [];
      const side = sides.size > 1 ? 'mixed' : ([...sides][0] ?? 'long');
      return [
        {
          symbol: held.size === 1 ? first.symbol : null,
          side,
          entry: first.time,
          exit: last.time,
          returnPct: (Number(t.netPnl) / opened) * 100,
        } satisfies MarketTrade,
      ];
    });
  }
  const out: MarketTrade[] = [];
  const holdings = new Map<
    string,
    { held: number; opened: number; cash: number; entry: string; side: 'long' | 'short' }
  >();
  for (const f of fills) {
    const h = holdings.get(f.instrumentId) ?? {
      held: 0,
      opened: 0,
      cash: 0,
      entry: f.time,
      side: isBuy(f) ? ('long' as const) : ('short' as const),
    };
    const { signed, opening } = opens(f, h.held);
    const value = Number(f.quantity) * Number(f.price);
    if (opening) h.opened += value;
    h.cash -= signed * Number(f.price) + Number(f.commission);
    h.held = settle(h.held + signed);
    if (h.held !== 0) {
      holdings.set(f.instrumentId, h);
      continue;
    }
    holdings.delete(f.instrumentId);
    out.push({
      symbol: f.symbol,
      side: h.side,
      entry: h.entry,
      exit: f.time,
      returnPct: (h.cash / h.opened) * 100,
    });
  }
  return out;
}

const isBuy = (f: BacktestFill) => f.side.startsWith('buy');
/** Fractional shares leave dust when they are added and taken away. */
const settle = (q: number) => (Math.abs(q) < 1e-6 ? 0 : q);

/** The symbols whose bars the comparison reads: SPY, QQQ where it fits, and the fund itself. */
export function marketSymbols(input: { trades: readonly MarketTrade[]; nasdaq: boolean }): {
  indexes: string[];
  own: string[];
  /** The one symbol every trade held. */
  single: string | null;
} {
  const indexes = input.nasdaq ? ['SPY', 'QQQ'] : ['SPY'];
  const held = [...new Set(input.trades.flatMap((t) => (t.symbol ? [t.symbol] : [])))];
  const single = held.length === 1 && input.trades.every((t) => t.symbol !== null);
  const own = held.filter((s) => isLeveragedEtf(s) || (single && !indexes.includes(s)));
  return { indexes, own, single: single ? (held[0] ?? null) : null };
}

/** A benchmark's bars, with the mean return over every window of a length kept as asked for. */
class Benchmark {
  private readonly starts: number[];
  private readonly means = new Map<string, number>();
  constructor(readonly bars: readonly MarketBar[]) {
    this.starts = bars.map((b) => Date.parse(b.start));
  }

  /** The bar a fill fell in and whether it was at its open or its close; null outside the bars. */
  at(time: string): { i: number; close: boolean } | null {
    const t = Date.parse(time);
    let lo = 0;
    let hi = this.starts.length - 1;
    let i = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if ((this.starts[mid] as number) <= t) {
        i = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    const bar = this.bars[i];
    if (!bar) return null;
    const start = this.starts[i] as number;
    const end = Date.parse(bar.end);
    // A fill on a day the benchmark has no bar for is not one to compare.
    if (t > end && nyDate(time) !== nyDate(bar.start)) return null;
    return { i, close: t - start > end - t };
  }

  /** Its return from one fill to the other, and over all windows of that length and shape. */
  window(entry: string, exit: string): { same: number; all: number } | null {
    const a = this.at(entry);
    const b = this.at(exit);
    if (!a || !b || b.i < a.i) return null;
    const same = (this.price(b.i, b.close) / this.price(a.i, a.close) - 1) * 100;
    return { same, all: this.mean(b.i - a.i, a.close, b.close) };
  }

  private price(i: number, close: boolean): number {
    const bar = this.bars[i] as MarketBar;
    return close ? bar.close : bar.open;
  }

  private mean(length: number, fromClose: boolean, toClose: boolean): number {
    const key = `${length}|${fromClose}|${toClose}`;
    let m = this.means.get(key);
    if (m === undefined) {
      let sum = 0;
      const n = this.bars.length - length;
      for (let i = 0; i < n; i++)
        sum += this.price(i + length, toClose) / this.price(i, fromClose) - 1;
      m = (sum / n) * 100;
      this.means.set(key, m);
    }
    return m;
  }
}

/** The mean's t value when trades entered in one month count as one draw. */
export function clusteredT(values: readonly number[], months: readonly string[]): number | null {
  const n = values.length;
  if (n === 0) return null;
  const m = mean(values);
  const sums = new Map<string, number>();
  values.forEach((v, i) => {
    const k = months[i] as string;
    sums.set(k, (sums.get(k) ?? 0) + v - m);
  });
  const g = sums.size;
  if (g < 2) return null;
  const squares = [...sums.values()].reduce((a, s) => a + s * s, 0);
  const se = Math.sqrt((squares * g) / (g - 1)) / n;
  return se > 1e-12 ? m / se : null;
}

interface Row {
  trade: MarketTrade;
  month: string;
  /** Its windows by benchmark; `own` only where the traded fund is one. */
  by: Map<string, { same: number; all: number }>;
}

function figures(rows: readonly Row[], order: readonly string[]): MarketFigures | null {
  if (rows.length === 0) return null;
  const months = rows.map((r) => r.month);
  const count = new Set(months).size;
  const tooFew = rows.length < MARKET_MIN_TRADES || count < MARKET_MIN_MONTHS;
  const t = (v: number[]) => {
    const x = tooFew ? null : clusteredT(v, months);
    return x === null ? null : round(x, 2);
  };
  return {
    trades: rows.length,
    months: count,
    averageReturnPct: round(mean(rows.map((r) => r.trade.returnPct))),
    tooFew,
    against: order.flatMap((benchmark) => {
      const windows = rows.map((r) => r.by.get(benchmark));
      // Only where every trade of the group has one, so each line covers the same trades.
      if (windows.some((w) => w === undefined)) return [];
      const same = windows.map((w) => w?.same ?? 0);
      const difference = rows.map((r, i) => r.trade.returnPct - (same[i] as number));
      const timing = windows.map((w) => (w?.same ?? 0) - (w?.all ?? 0));
      return [
        {
          benchmark,
          sameDaysPct: round(mean(same)),
          differencePct: round(mean(difference)),
          differenceT: t(difference),
          allWindowsPct: round(mean(windows.map((w) => w?.all ?? 0))),
          timingPct: round(mean(timing)),
          timingT: t(timing),
        },
      ];
    }),
  };
}

/** The capital held at `weight` from the first open: its return and its deepest fall, %. */
function hold(
  bars: readonly MarketBar[],
  weight: number,
  costs: Pick<
    MarketComparisonInput,
    'initialCapital' | 'slippageBps' | 'commissionPerShare' | 'commissionMin'
  >,
): MarketHold & { values: number[] } {
  let before = bars[0]?.open ?? 1;
  // Bought once at the run's own costs, and held to the end like the run's book.
  const shares = (costs.initialCapital * weight) / before;
  const commission =
    shares > 0 ? Math.max(costs.commissionMin, shares * costs.commissionPerShare) : 0;
  let value = 1 - (weight * costs.slippageBps) / 10_000 - commission / costs.initialCapital;
  let peak = 1;
  let deepest = 0;
  const values: number[] = [];
  for (const b of bars) {
    value *= 1 + weight * (b.close / before - 1);
    before = b.close;
    peak = Math.max(peak, value);
    deepest = Math.max(deepest, 1 - value / peak);
    values.push(value);
  }
  return {
    netReturnPct: round((value - 1) * 100, 2),
    maxDrawdownPct: round(deepest * 100, 2),
    values,
  };
}

/**
 * The comparison of one completed run. Says why instead when SPY has no bars for the window;
 * a missing second benchmark is only left out.
 */
export function compareWithMarket(input: MarketComparisonInput): StoredMarketComparison {
  const inside = new Map(
    [...input.bars].map(([symbol, bars]) => [
      symbol,
      bars.filter((b) => {
        const day = nyDate(b.start);
        return day >= input.from && day <= input.to;
      }),
    ]),
  );
  const spyBars = inside.get('SPY') ?? [];
  if (spyBars.length === 0)
    return { version: 1, unavailable: 'There are no SPY prices for this window' };

  const all = input.options ? [] : marketTrades(input.trades, input.fills);
  const { indexes, own, single } = marketSymbols({ trades: all, nasdaq: input.nasdaq });
  const benchmarks = new Map(
    [...inside].filter(([, bars]) => bars.length > 0).map(([s, bars]) => [s, new Benchmark(bars)]),
  );
  const rows: Row[] = [];
  for (const trade of all) {
    const by: Row['by'] = new Map();
    // Selling short earns when the benchmark falls, so it is counted sold short too.
    const sign = trade.side === 'short' ? -1 : 1;
    const add = (key: string, symbol: string) => {
      const w = benchmarks.get(symbol)?.window(trade.entry, trade.exit);
      if (w) by.set(key, { same: sign * w.same, all: sign * w.all });
    };
    for (const s of indexes) add(s, s);
    if (trade.symbol && own.includes(trade.symbol)) add('own', trade.symbol);
    if (by.has('SPY')) rows.push({ trade, month: nyDate(trade.entry).slice(0, 7), by });
  }

  const held = [...new Set(all.flatMap((t) => (t.symbol ? [t.symbol] : [])))];
  const leveraged = held.filter(isLeveragedEtf).sort();
  const kindOf = (t: MarketTrade): MarketPartKey =>
    t.side === 'short' ? 'short' : t.symbol && isInverseEtf(t.symbol) ? 'inverse' : 'long';
  const part = (key: MarketPartKey, of: readonly Row[]): MarketPart | null => {
    // The fund itself leads where trades held a leveraged one: the multiple is in both then.
    const order = of.some((r) => r.trade.symbol && isLeveragedEtf(r.trade.symbol))
      ? ['own', ...indexes]
      : [...indexes, 'own'];
    const whole = figures(of, order);
    if (!whole) return null;
    const cut = Date.parse(input.versionAt);
    const after = (r: Row) => Date.parse(r.trade.entry) >= cut;
    return {
      key,
      all: whole,
      before: figures(
        of.filter((r) => !after(r)),
        order,
      ),
      after: figures(of.filter(after), order),
    };
  };
  const kinds = [...new Set(rows.map((r) => kindOf(r.trade)))];
  const parts = [
    part('all', rows),
    ...(kinds.length > 1
      ? (['long', 'inverse', 'short'] as const).map((k) =>
          part(
            k,
            rows.filter((r) => kindOf(r.trade) === k),
          ),
        )
      : []),
  ].filter((p): p is MarketPart => p !== null);

  const bought = hold(spyBars, 1, input);
  const qqqBars = inside.get('QQQ') ?? [];
  const qqq = qqqBars.length > 0 ? hold(qqqBars, 1, input) : null;
  const exposed = hold(spyBars, input.averageExposurePct / 100, input);
  const edge = edgeOf(rows, input.netReturnPct, input.maxDrawdownPct, bought, [...indexes, 'own']);
  const line = new Map<string, number>();
  spyBars.forEach((b, i) =>
    line.set(nyDate(b.start), round((bought.values[i] as number) * input.initialCapital, 2)),
  );
  return {
    version: 1,
    versionAt: input.versionAt,
    perTrade: parts.length > 0 ? parts : null,
    ...(parts.length > 0
      ? {}
      : { noPerTrade: input.options ? ('options' as const) : ('no_trades' as const) }),
    leveraged,
    timingOnly: single && !isLeveragedEtf(single) ? [single] : [],
    leftOut: all.length - rows.length,
    ...(edge ? { edge } : {}),
    window: {
      from: nyDate((spyBars[0] as MarketBar).start),
      to: nyDate((spyBars.at(-1) as MarketBar).start),
      strategy: {
        netReturnPct: input.netReturnPct,
        maxDrawdownPct: input.maxDrawdownPct,
      },
      spy: { netReturnPct: bought.netReturnPct, maxDrawdownPct: bought.maxDrawdownPct },
      spyAtExposure: {
        exposurePct: input.averageExposurePct,
        netReturnPct: exposed.netReturnPct,
        maxDrawdownPct: exposed.maxDrawdownPct,
      },
      ...(qqq
        ? { qqq: { netReturnPct: qqq.netReturnPct, maxDrawdownPct: qqq.maxDrawdownPct } }
        : {}),
      line: [...line],
    },
  };
}

/** One compared trade in percentages: its entry day, its return and SPY's over the same days. */
export interface MarketTradeRow {
  /** New York day of the entry. */
  day: string;
  returnPct: number;
  /** SPY over the trade's own days, counted sold short for a short trade. */
  spyPct: number;
}

/**
 * A run's closed trades beside SPY, trade by trade (N1006, the "what if" scorer). The same
 * windows as `compareWithMarket`; trades SPY has no bar for are left out. Percentages only.
 */
export function marketTradeRows(input: {
  trades: readonly BacktestTrade[];
  fills: readonly BacktestFill[];
  spy: readonly MarketBar[];
  from: string;
  to: string;
}): MarketTradeRow[] {
  const bars = input.spy.filter((b) => {
    const day = nyDate(b.start);
    return day >= input.from && day <= input.to;
  });
  if (bars.length === 0) return [];
  const spy = new Benchmark(bars);
  return marketTrades(input.trades, input.fills).flatMap((trade) => {
    const w = spy.window(trade.entry, trade.exit);
    if (!w) return [];
    const sign = trade.side === 'short' ? -1 : 1;
    return [{ day: nyDate(trade.entry), returnPct: trade.returnPct, spyPct: sign * w.same }];
  });
}

const perPoint = (ret: number, dd: number) => (dd > 0 ? round(ret / dd, 2) : null);

/** The edge sheet's figures from the compared trades (N982); null without any. */
function edgeOf(
  rows: readonly Row[],
  netReturnPct: number,
  maxDrawdownPct: number,
  spy: MarketHold,
  order: readonly string[],
): MarketEdge | null {
  if (rows.length === 0) return null;
  const years = new Map<string, Row[]>();
  for (const r of rows) {
    const y = r.month.slice(0, 4);
    years.set(y, [...(years.get(y) ?? []), r]);
  }
  const returns = rows.map((r) => r.trade.returnPct);
  const best = [...returns].sort((a, b) => b - a).slice(0, 5);
  const sum = (v: readonly number[]) => v.reduce((a, b) => a + b, 0);
  const total = sum(returns);
  const early = rows.filter((r) => {
    const d = nyDate(r.trade.entry);
    return d >= MARKET_EARLY_FROM && d <= MARKET_EARLY_TO;
  });
  return {
    years: [...years]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([year, of]) => ({
        year,
        trades: of.length,
        averageReturnPct: round(mean(of.map((r) => r.trade.returnPct))),
        differencePct: round(mean(of.map((r) => r.trade.returnPct - (r.by.get('SPY')?.same ?? 0)))),
      })),
    bestFivePct: round(sum(best), 2),
    allTradesPct: round(total, 2),
    bestFiveSharePct: total > 0 ? round((sum(best) / total) * 100, 1) : null,
    returnPerDrawdown: perPoint(netReturnPct, maxDrawdownPct),
    spyReturnPerDrawdown: perPoint(spy.netReturnPct, spy.maxDrawdownPct),
    early: early.length > 0 ? figures(early, order) : null,
  };
}

const signed = (x: number, places = 2) =>
  `${x < 0 ? '−' : x > 0 ? '+' : ''}${Math.abs(x).toFixed(places)}`;
const tText = (t: number | null) => (t === null ? '' : `, t ${signed(t, 1).replace('+', '')}`);

/** One line in words for a group of trades beside the benchmark that leads it. */
export function marketInWords(f: MarketFigures, timingOnly = false): string {
  const a = f.against[0];
  if (!a) return '';
  const name = a.benchmark;
  const few = f.tooFew
    ? ` Too few trades for a t value (${f.trades} in ${f.months} ${f.months === 1 ? 'month' : 'months'}).`
    : '';
  const clear = (t: number | null) => t !== null && Math.abs(t) >= MARKET_CLEAR_T;
  const difference = clear(a.differenceT)
    ? a.differencePct > 0
      ? `Trades beat ${name} over the same days`
      : `Trades trail ${name} over the same days`
    : f.tooFew
      ? `Trades against ${name} over the same days`
      : `Trades match ${name} over the same days`;
  const timing = clear(a.timingT)
    ? a.timingPct > 0
      ? 'timing adds'
      : 'timing costs'
    : f.tooFew
      ? 'timing'
      : 'timing adds nothing clear';
  const second = `${timing} (${signed(a.timingPct)}%${tText(a.timingT)})`;
  if (timingOnly) return `${second.charAt(0).toUpperCase()}${second.slice(1)}.${few}`;
  // Trades less the fund they held are what the orders cost, whatever its t value.
  if (name === 'own')
    return `Holding the same ETF over the same days leaves ${signed(a.differencePct)}% a trade for costs and fills; ${second}.${few}`;
  return `${difference} (${signed(a.differencePct)}%${tText(a.differenceT)}); ${second}.${few}`;
}

const savedOn = (at: string) =>
  new Date(at).toLocaleDateString('en-US', {
    timeZone: 'America/New_York',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

/** The caution shown whenever most trades came before the version was saved; else null. */
export function tunedCaution(c: MarketComparison): string | null {
  const whole = c.perTrade?.[0];
  if (!whole) return null;
  const before = whole.before?.trades ?? 0;
  if (before * 2 <= whole.all.trades) return null;
  return (
    `Tuned on this period: ${before} of ${whole.all.trades} trades were entered before this version ` +
    `was saved on ${savedOn(c.versionAt)}, so its rules may have been chosen because they did well here. ` +
    'Only the trades entered after that date are out of sample.'
  );
}

/** The figure the strategy list shows: the trades less SPY over the same days. */
export function marketHeadline(
  c: StoredMarketComparison | null,
): { differencePct: number; t: number | null; trades: number } | null {
  if (!c || 'unavailable' in c) return null;
  // Trades in SPY itself differ from holding it by their costs alone: no figure to rank by.
  if (c.timingOnly.includes('SPY')) return null;
  const f = c.perTrade?.[0]?.all;
  const spy = f?.against.find((a) => a.benchmark === 'SPY');
  return f && spy
    ? { differencePct: spy.differencePct, t: spy.differenceT, trades: f.trades }
    : null;
}
