import { isLongGap } from '../lab/gaps';
import type { OptionSignalField } from '../options/signals';
import { tradingDaysBetween } from './calendar';
import { SCREEN_FUNDAMENTAL_COLUMNS, type ScreenFundamentalColumn } from './fundamentals';
import type { YearRangeView } from './range-52w';

/**
 * The stock screener in Quantitative Research (ADR 0030): one row of key
 * values per US stock or ETF the data feed covers, worked out the same way
 * whichever feed gave the prices. "Today" is the latest session with
 * prices (today's once the market opens; the last one on a weekend), and
 * "yesterday" the session before it.
 */

/** One session's prices for a symbol; the latest may still be trading. */
export interface ScreenDay {
  /** New York date of the session. */
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface ScreenSource {
  symbol: string;
  name: string;
  assetClass: 'stock' | 'etf';
  exchange: string;
  /** The latest trade, when the feed has one; else the latest session's close. */
  last: number | null;
  lastAt: string | null;
  /** Oldest first, one per session, the latest possibly in progress. */
  days: ScreenDay[];
  /** Set when the instrument is already registered, so it can be charted at once. */
  instrumentId?: string | null;
}

/** Text columns of a screen row, then numeric ones, in wire order. */
export const SCREEN_TEXT_COLUMNS = ['symbol', 'name', 'assetClass', 'exchange'] as const;
export const SCREEN_PRICE_COLUMNS = [
  'last',
  'change',
  'changePct',
  'open',
  'high',
  'low',
  'volume',
  'dollarVolume',
  'prevClose',
  'prevChangePct',
  'gapPct',
  'rangePct',
  'change5dPct',
  'change1mPct',
  'high1m',
  'low1m',
  'fromHigh1mPct',
  'fromLow1mPct',
  'avgVolume20',
  'relVolume',
] as const;
/**
 * Options columns (options data brief v2 §10 item 9, ADR 0048), read from the
 * daily options recording when the screen's rows are fetched: IV30 and the
 * 1-week expected move in percent, IV rank 0–100, skew in volatility points,
 * and three ratios. Only the recorded underlyings have them.
 */
export const SCREEN_OPTION_COLUMNS = [
  'iv30Pct',
  'ivRank',
  'expectedMove1wPct',
  'ivRvRatio',
  'skewPts',
  'termStructure',
  'putCallOi',
] as const;
export type ScreenOptionColumn = (typeof SCREEN_OPTION_COLUMNS)[number];

/**
 * 52-week columns (N290, ADR 0099), read from the stored figures when the
 * screen's rows are fetched and rolled forward with today's prices: the low
 * and high, the last price against each in percent, and trading days since each.
 */
export const SCREEN_RANGE_COLUMNS = [
  'low52w',
  'fromLow52wPct',
  /** Trading days since the 52-week low (0: today). */
  'lowAge',
  'high52w',
  'fromHigh52wPct',
  /** Trading days since the 52-week high. */
  'highAge',
  /** Last price against the close 50 and 200 trading days ago (N463), from the stored closes. */
  'change50dPct',
  'change200dPct',
] as const;
export type ScreenRangeColumn = (typeof SCREEN_RANGE_COLUMNS)[number];

/** Every numeric column: the price ones, the company ones (ADR 0031), the options ones, then the 52-week ones. */
export const SCREEN_NUMBER_COLUMNS = [
  ...SCREEN_PRICE_COLUMNS,
  ...SCREEN_FUNDAMENTAL_COLUMNS,
  ...SCREEN_OPTION_COLUMNS,
  ...SCREEN_RANGE_COLUMNS,
] as const;
export type ScreenTextColumn = (typeof SCREEN_TEXT_COLUMNS)[number];
export type ScreenPriceColumn = (typeof SCREEN_PRICE_COLUMNS)[number];
export type ScreenNumberColumn =
  ScreenPriceColumn | ScreenFundamentalColumn | ScreenOptionColumn | ScreenRangeColumn;
export type ScreenColumn = ScreenTextColumn | ScreenNumberColumn;

export type ScreenRow = Record<ScreenTextColumn, string> &
  Record<ScreenNumberColumn, number | null> & {
    lastAt: string | null;
    instrumentId: string | null;
  };

/**
 * A row on the wire: the text columns, the price columns, `lastAt` and
 * `instrumentId`, then the company columns, then the options columns, in the
 * orders above. About
 * 12,000 rows stay near a megabyte this way. Rows from before the company
 * columns simply end early, and read as having none.
 */
export type ScreenRowTuple = (string | number | null)[];

/** Sessions in "a month" and in the average volume. */
export const SCREEN_MONTH_SESSIONS = 21;
export const SCREEN_VOLUME_SESSIONS = 20;
/** Calendar days of daily bars a screen needs: a month of sessions, holidays included. */
export const SCREEN_HISTORY_DAYS = 45;

const pct = (to: number | undefined | null, from: number | undefined | null) =>
  to == null || from == null || !(from > 0) ? null : round(((to - from) / from) * 100, 2);
const round = (n: number, places: number) => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};
const price = (n: number | undefined | null) => (n == null ? null : round(n, 4));

/** Whether no session lies between two days, so that `before` is the session just before `after`. */
const justBefore = (before: string | undefined, after: string | undefined) =>
  before !== undefined && after !== undefined && tradingDaysBetween(before, after) <= 1;

/**
 * The days since the last long gap. Tickers are reused, and the feed's previous
 * daily bar can be the old company's last one, from any time ago.
 */
function sinceLongGap(days: readonly ScreenDay[]): readonly ScreenDay[] {
  const from = days.findLastIndex((d, i) => {
    const before = days[i - 1];
    return before !== undefined && isLongGap(before.date, d.date);
  });
  return from > 0 ? days.slice(from) : days;
}

/**
 * Works out a symbol's row. `session` is the screen's "today": a symbol that
 * has not traded in it has no today values, and its latest close is
 * yesterday's. Yesterday is the session just before: when the earlier bar is
 * older (a halt, a day without a trade), yesterday's close, the changes from
 * it and the gap stay empty.
 */
export function screenRow(source: ScreenSource, session: string): ScreenRow {
  const days = sinceLongGap(source.days.filter((d) => d.date <= session));
  const latest = days.at(-1);
  const today = latest?.date === session ? latest : undefined;
  const before = today ? days.slice(0, -1) : days;
  const prev = before.at(-1);
  const prevPrev = before.at(-2);
  const prevDay = justBefore(prev?.date, session) ? prev : undefined;
  const prevPrevDay = justBefore(prevPrev?.date, prevDay?.date) ? prevPrev : undefined;
  const last = today ? (source.last ?? today.close) : (prev?.close ?? null);
  const monthDays = days.slice(-SCREEN_MONTH_SESSIONS);
  const high1m = monthDays.length ? Math.max(...monthDays.map((d) => d.high)) : null;
  const low1m = monthDays.length ? Math.min(...monthDays.map((d) => d.low)) : null;
  // Closes N sessions before today, counting yesterday as one.
  const closeAgo = (n: number) => before.at(-n)?.close;
  const volumes = before.slice(-SCREEN_VOLUME_SESSIONS).map((d) => d.volume);
  const avgVolume = volumes.length
    ? Math.round(volumes.reduce((a, b) => a + b, 0) / volumes.length)
    : null;
  const volume = today ? today.volume : null;
  return {
    symbol: source.symbol,
    name: source.name,
    assetClass: source.assetClass,
    exchange: source.exchange,
    last: price(last),
    change: today && last != null && prevDay ? price(last - prevDay.close) : null,
    changePct: today ? pct(last, prevDay?.close) : null,
    open: price(today?.open),
    high: price(today?.high),
    low: price(today?.low),
    volume,
    dollarVolume: volume != null && last != null ? Math.round(volume * last) : null,
    prevClose: price(prevDay?.close),
    prevChangePct: pct(prevDay?.close, prevPrevDay?.close),
    gapPct: today ? pct(today.open, prevDay?.close) : null,
    rangePct: today ? pct(today.high, today.low) : null,
    change5dPct: pct(last, closeAgo(5)),
    change1mPct: pct(last, closeAgo(SCREEN_MONTH_SESSIONS)),
    high1m: price(high1m),
    low1m: price(low1m),
    fromHigh1mPct: pct(last, high1m),
    fromLow1mPct: pct(last, low1m),
    avgVolume20: avgVolume,
    relVolume:
      volume != null && avgVolume != null && avgVolume > 0 ? round(volume / avgVolume, 2) : null,
    lastAt: today ? source.lastAt : null,
    instrumentId: source.instrumentId ?? null,
    ...NO_FUNDAMENTALS,
    ...NO_OPTIONS,
    ...NO_RANGE,
  };
}

const NO_OPTIONS = Object.fromEntries(SCREEN_OPTION_COLUMNS.map((c) => [c, null])) as Record<
  ScreenOptionColumn,
  null
>;

/** A recorded day's options signal as screener columns (percent where the screener shows percent). */
export function screenOptionColumns(
  v: Partial<Record<OptionSignalField, number | null>>,
): Record<ScreenOptionColumn, number | null> {
  const times = (x: number | null | undefined, k: number, places: number) =>
    x == null || !Number.isFinite(x) ? null : round(x * k, places);
  return {
    iv30Pct: times(v.iv30, 100, 2),
    ivRank: times(v.iv_rank_252d, 1, 1),
    expectedMove1wPct: times(v.expected_move_5d_pct, 100, 2),
    ivRvRatio: times(v.iv_rv_ratio, 1, 2),
    skewPts: times(v.skew_30d, 100, 2),
    termStructure: times(v.term_structure, 1, 3),
    putCallOi: times(v.put_call_oi, 1, 2),
  };
}

/** Sets a wire row's options columns, padding a row that ends before them. */
export function withScreenOptions(
  tuple: ScreenRowTuple,
  cols: Record<ScreenOptionColumn, number | null>,
): ScreenRowTuple {
  const base =
    SCREEN_TEXT_COLUMNS.length +
    SCREEN_PRICE_COLUMNS.length +
    2 +
    SCREEN_FUNDAMENTAL_COLUMNS.length;
  const out = tuple.slice(0, base);
  while (out.length < base) out.push(null);
  // Any 52-week columns after the options ones stay.
  const after = tuple.slice(base + SCREEN_OPTION_COLUMNS.length);
  return [...out, ...SCREEN_OPTION_COLUMNS.map((c) => cols[c]), ...after];
}

const NO_RANGE = Object.fromEntries(SCREEN_RANGE_COLUMNS.map((c) => [c, null])) as Record<
  ScreenRangeColumn,
  null
>;

/** A stock's 52-week figures as screener columns. */
export function screenRangeColumns(v: YearRangeView): Record<ScreenRangeColumn, number | null> {
  return {
    low52w: round(v.low.price, 4),
    fromLow52wPct: v.fromLowPct,
    lowAge: v.low.days,
    high52w: round(v.high.price, 4),
    fromHigh52wPct: v.fromHighPct,
    highAge: v.high.days,
    change50dPct: v.change50dPct,
    change200dPct: v.change200dPct,
  };
}

/** Sets a wire row's 52-week columns, padding a row that ends before them. */
export function withScreenRange(
  tuple: ScreenRowTuple,
  cols: Record<ScreenRangeColumn, number | null>,
): ScreenRowTuple {
  const base =
    SCREEN_TEXT_COLUMNS.length +
    SCREEN_PRICE_COLUMNS.length +
    2 +
    SCREEN_FUNDAMENTAL_COLUMNS.length +
    SCREEN_OPTION_COLUMNS.length;
  const out = tuple.slice(0, base);
  while (out.length < base) out.push(null);
  return [...out, ...SCREEN_RANGE_COLUMNS.map((c) => cols[c])];
}

const NO_FUNDAMENTALS = Object.fromEntries(
  SCREEN_FUNDAMENTAL_COLUMNS.map((c) => [c, null]),
) as Record<ScreenFundamentalColumn, null>;

/** The screen's "today": the latest session any symbol has prices for. */
export function screenSession(sources: readonly ScreenSource[]): string | null {
  let latest: string | null = null;
  for (const s of sources) {
    const d = s.days.at(-1)?.date;
    if (d && (!latest || d > latest)) latest = d;
  }
  return latest;
}

export function toScreenTuple(row: ScreenRow): ScreenRowTuple {
  return [
    ...SCREEN_TEXT_COLUMNS.map((c) => row[c]),
    ...SCREEN_PRICE_COLUMNS.map((c) => row[c]),
    row.lastAt,
    row.instrumentId,
    ...SCREEN_FUNDAMENTAL_COLUMNS.map((c) => row[c]),
    ...SCREEN_OPTION_COLUMNS.map((c) => row[c]),
    ...SCREEN_RANGE_COLUMNS.map((c) => row[c]),
  ];
}

export function fromScreenTuple(tuple: ScreenRowTuple): ScreenRow {
  const row = {} as ScreenRow;
  let i = 0;
  for (const c of SCREEN_TEXT_COLUMNS) row[c] = String(tuple[i++] ?? '');
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  for (const c of SCREEN_PRICE_COLUMNS) row[c] = num(tuple[i++]);
  const lastAt = tuple[i++];
  const instrumentId = tuple[i++];
  row.lastAt = typeof lastAt === 'string' ? lastAt : null;
  row.instrumentId = typeof instrumentId === 'string' ? instrumentId : null;
  for (const c of SCREEN_FUNDAMENTAL_COLUMNS) row[c] = num(tuple[i++]);
  for (const c of SCREEN_OPTION_COLUMNS) row[c] = num(tuple[i++]);
  for (const c of SCREEN_RANGE_COLUMNS) row[c] = num(tuple[i++]);
  return row;
}
