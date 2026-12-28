import { shownPct } from '../decimals';
import { addDays, NYSE_ZONE } from '../market/calendar';
import { formatClock, type DisplayPreferences } from '../time';
import { daysBetween } from './chain';
import type { DeriveRow, ExpiryValues } from './derive';
import { DAYS_PER_YEAR } from './pricing';
import type { OptionSignalValues } from './signals';

/**
 * The live chain for Research › Options (options data brief v2 §7, §10 item
 * 8, ADR 0048). On request the worker fetches one underlying's delayed
 * chain, works out IV, delta and gamma itself and keeps this view for 15
 * minutes. The view holds the app's computed values plus open interest and
 * volume per strike, and the feed's bid and ask (option chain brief v0.2
 * step 0, ADR 0048 amended): never a last price or a greek as the source
 * reported it. The bid and ask feed the N511 spread check; showing them is
 * gated by the display-terms launch check (brief v0.2 D1).
 */

/** A view this recent is shown again instead of fetching the chain (brief §10 item 8). */
export const LIVE_CHAIN_CACHE_MINUTES = 15;
/** Strikes further than this from the underlying are left out of the view (not out of the figures). */
export const LIVE_CHAIN_STRIKE_RANGE = 0.3;
/** Expiries further out than this are left out of the view. */
export const LIVE_CHAIN_MAX_DAYS = 400;
/** The expected-move cone runs this many calendar days ahead. */
export const CONE_MAX_DAYS = 60;

/**
 * The stock feed a `quote` price came from: Alpaca's real-time consolidated
 * feed (`sip`, N609), its 15-minute delayed one, or IEX's own trades.
 */
export type LiveChainPriceFeed = 'sip' | 'delayed_sip' | 'iex';

/**
 * How current the chain's quotes are, in words (N609): OPRA quotes are real
 * time as of the chain time; the indicative and CBOE feeds were about 15
 * minutes delayed.
 */
export function chainQuotesText(feed: LiveChainView['feed']): string {
  return feed === 'opra' ? 'real-time OPRA quotes' : 'about 15 minutes delayed';
}

/** What the chain's Bid × Ask are, in words (N609). */
export function chainBidAskText(feed: LiveChainView['feed']): string {
  return feed === 'opra'
    ? 'Bid × Ask are the OPRA quotes as of the chain time.'
    : 'Bid × Ask are the feed’s delayed quotes, never OPRA.';
}

/**
 * What the chain was priced at, in words (N564): "$672.16 (delayed consolidated
 * trade, 3:42 PM ET)", "$672.16 (consolidated trade, 12:42 PM PT)", "$672.16 (IEX trade, 3:42 PM ET)" or "$672.16 (last close)",
 * with the time written as the chain time is.
 */
export function pricedAtText(
  view: Pick<LiveChainView, 'underlyingPrice' | 'priceSource' | 'priceTime' | 'priceFeed'>,
  /** The Profile time zone (N676); the default reads in ET. */
  prefs: DisplayPreferences = { timeZone: NYSE_ZONE, locale: 'en-US' },
): string {
  const price = `$${view.underlyingPrice.toFixed(2)}`;
  if (view.priceSource === 'close') return `${price} (last close)`;
  if (view.priceSource === 'quote' && view.priceTime) {
    const what =
      view.priceFeed === 'iex'
        ? 'IEX trade'
        : view.priceFeed === 'sip'
          ? 'consolidated trade'
          : 'delayed consolidated trade';
    return `${price} (${what}, ${formatClock(view.priceTime, prefs)})`;
  }
  return `${price} (the chain's own price)`;
}

export interface LiveChainSide {
  /** The app's computed values; null when the contract had no usable quote. */
  iv: number | null;
  delta: number | null;
  gamma: number | null;
  openInterest: number | null;
  volume: number | null;
  /**
   * The feed's quote (option chain brief v0.2 step 0); null when the feed had
   * no such side. Absent on views stored before step 0.
   */
  bid?: number | null | undefined;
  ask?: number | null | undefined;
  /**
   * N511 (ADR 0145): the quote's spread as a % of its mid, worked out by the
   * app from the bid and ask; null when the quote had no usable sides.
   * Absent on views stored before N511.
   */
  spreadPct?: number | null | undefined;
}

export interface LiveChainStrike {
  strike: number;
  call: LiveChainSide | null;
  put: LiveChainSide | null;
  /** Dollar gamma per 1% move at this strike: calls, puts and calls − puts (brief §4.8). */
  callGex: number | null;
  putGex: number | null;
}

export interface LiveChainExpiry extends ExpiryValues {
  /** The strike nearest the forward. */
  atmStrike: number | null;
  strikes: LiveChainStrike[];
}

export interface LiveChainView {
  symbol: string;
  /** The chain file's own time (UTC ISO): what the screen names under the section. */
  chainTime: string;
  /** The New York date the chain is priced on. */
  asOfDate: string;
  /** The price the chain was priced against. */
  underlyingPrice: number;
  /**
   * Where that price came from: a current delayed trade of the underlying
   * (N564, brief v0.2 D4), the chain file's own price, or the last daily
   * close when neither is had.
   */
  priceSource: 'quote' | 'chain' | 'close';
  /** With `quote`: the trade's time (UTC ISO) and the stock feed it came from. */
  priceTime?: string | undefined;
  priceFeed?: LiveChainPriceFeed | undefined;
  riskFreeRate: number;
  dividendYield: number;
  /** The figures row: the daily signal fields worked out on this chain. */
  values: OptionSignalValues;
  /** Prior days of recorded IV30 behind IV rank and percentile. */
  ivHistoryDays: number;
  expiries: LiveChainExpiry[];
  /** Gamma exposure per strike over every expiry in the view. */
  gexByStrike: { strike: number; callGex: number; putGex: number }[];
  /** Open interest per strike over every expiry in the view. */
  oiByStrike: { strike: number; callOi: number; putOi: number }[];
  /** Contracts in the file, and how many were left out as malformed. */
  contracts: number;
  skipped: number;
  /** Which feed the chain came from (ADR 0134): `opra` on Alpaca Plus (N609); earlier `alpaca_indicative`. */
  feed: 'cboe' | 'opra' | 'alpaca_indicative';
}

const gexOf = (row: DeriveRow | undefined, S: number) =>
  row && row.gamma != null && row.openInterest != null && Number.isFinite(row.gamma)
    ? (row.gamma * row.openInterest * 100 * S * S) / 100
    : null;

/** N511: a quote's spread as a % of its mid; a zero bid is a 200% spread. */
export function spreadPctOf(bid: number | null, ask: number | null): number | null {
  if (bid == null || ask == null || !(ask > 0) || bid < 0 || bid > ask) return null;
  const mid = (bid + ask) / 2;
  return Math.round(((ask - bid) / mid) * 10_000) / 100;
}

const side = (row: DeriveRow | undefined): LiveChainSide | null =>
  row
    ? {
        iv: row.iv,
        delta: row.delta,
        gamma: row.gamma,
        openInterest: row.openInterest,
        volume: row.volume,
        bid: row.bid,
        ask: row.ask,
        spreadPct: spreadPctOf(row.bid, row.ask),
      }
    : null;

/**
 * Builds the stored view from a computed chain and its derived figures.
 * `rows` carry the app's computed IV, delta and gamma (never the source's).
 */
export function buildLiveChainView(input: {
  symbol: string;
  chainTime: string;
  asOfDate: string;
  S: number;
  priceSource: LiveChainView['priceSource'];
  priceTime?: string | undefined;
  priceFeed?: LiveChainPriceFeed | undefined;
  r: number;
  q: number;
  rows: readonly DeriveRow[];
  values: OptionSignalValues;
  ivHistoryDays: number;
  expiries: readonly ExpiryValues[];
  atmStrikes: ReadonlyMap<string, number | undefined>;
  skipped: number;
  /** The source's feed tag; CBOE's file when not given. */
  feed?: LiveChainView['feed'];
}): LiveChainView {
  const { S } = input;
  const lo = S * (1 - LIVE_CHAIN_STRIKE_RANGE);
  const hi = S * (1 + LIVE_CHAIN_STRIKE_RANGE);
  const byExpiry = new Map<string, DeriveRow[]>();
  for (const row of input.rows) {
    const days = daysBetween(input.asOfDate, row.expiry);
    if (days < 0 || days > LIVE_CHAIN_MAX_DAYS || row.strike < lo || row.strike > hi) continue;
    const list = byExpiry.get(row.expiry) ?? [];
    list.push(row);
    byExpiry.set(row.expiry, list);
  }
  const gex = new Map<number, { callGex: number; putGex: number }>();
  const oi = new Map<number, { callOi: number; putOi: number }>();
  const expiries: LiveChainExpiry[] = [];
  for (const e of input.expiries) {
    const rows = byExpiry.get(e.expiry);
    if (!rows) continue;
    const strikes = [...new Set(rows.map((x) => x.strike))].sort((a, b) => a - b);
    const out: LiveChainStrike[] = strikes.map((strike) => {
      const call = rows.find((x) => x.strike === strike && x.right === 'call');
      const put = rows.find((x) => x.strike === strike && x.right === 'put');
      const callGex = gexOf(call, S);
      const putGex = gexOf(put, S);
      const g = gex.get(strike) ?? { callGex: 0, putGex: 0 };
      g.callGex += callGex ?? 0;
      g.putGex += putGex ?? 0;
      gex.set(strike, g);
      const o = oi.get(strike) ?? { callOi: 0, putOi: 0 };
      o.callOi += call?.openInterest ?? 0;
      o.putOi += put?.openInterest ?? 0;
      oi.set(strike, o);
      return { strike, call: side(call), put: side(put), callGex, putGex };
    });
    expiries.push({ ...e, atmStrike: input.atmStrikes.get(e.expiry) ?? null, strikes: out });
  }
  const sortedKeys = <T>(m: Map<number, T>) => [...m.entries()].sort((a, b) => a[0] - b[0]);
  return {
    symbol: input.symbol,
    chainTime: input.chainTime,
    asOfDate: input.asOfDate,
    underlyingPrice: S,
    priceSource: input.priceSource,
    ...(input.priceSource === 'quote'
      ? { priceTime: input.priceTime, priceFeed: input.priceFeed }
      : {}),
    riskFreeRate: input.r,
    dividendYield: input.q,
    values: input.values,
    ivHistoryDays: input.ivHistoryDays,
    expiries,
    gexByStrike: sortedKeys(gex).map(([strike, g]) => ({ strike, ...g })),
    oiByStrike: sortedKeys(oi).map(([strike, o]) => ({ strike, ...o })),
    contracts: input.rows.length,
    skipped: input.skipped,
    feed: input.feed ?? 'cboe',
  };
}

export interface ConePoint {
  /** Calendar date (YYYY-MM-DD). */
  date: string;
  days: number;
  /** The 1-standard-deviation band: S × (1 ± IV × √(days ÷ 365)). */
  upper: number;
  lower: number;
  iv: number;
}

/**
 * The expected-move cone on the price chart (brief §7): from the price, one
 * point per expiry up to 60 days out at that expiry's at-the-money IV, so the
 * cone follows the term structure. Starts at the price on the chain's day.
 */
export function expectedMoveCone(
  view: Pick<LiveChainView, 'asOfDate' | 'underlyingPrice' | 'expiries'>,
  maxDays = CONE_MAX_DAYS,
): ConePoint[] {
  const S = view.underlyingPrice;
  if (!(S > 0)) return [];
  const points: ConePoint[] = [];
  for (const e of view.expiries) {
    if (e.daysToExpiry <= 0 || e.daysToExpiry > maxDays) continue;
    if (e.atmIv == null || !(e.atmIv > 0)) continue;
    const move = e.atmIv * Math.sqrt(e.daysToExpiry / DAYS_PER_YEAR);
    points.push({
      date: addDays(view.asOfDate, e.daysToExpiry),
      days: e.daysToExpiry,
      upper: S * (1 + move),
      lower: S * (1 - move),
      iv: e.atmIv,
    });
  }
  if (points.length === 0) return [];
  const first = points[0] as ConePoint;
  return [{ date: view.asOfDate, days: 0, upper: S, lower: S, iv: first.iv }, ...points];
}

/**
 * N511 (ADR 0145): the Start check for an options process. On the expiry its
 * rule targets (nearest `targetDte`, at least `minDte` out), the strikes
 * nearest the rule's pick (by delta when the rule picks by delta, else the
 * underlying's price) are read; when every one with a quote is wider than the
 * spread limit, Start warns. A warning only: it never blocks Start.
 */
export const START_CHECK_STRIKES = 5;

export function chainLiquidityWarning(input: {
  view: Pick<LiveChainView, 'asOfDate' | 'underlyingPrice' | 'expiries' | 'symbol'>;
  right: 'call' | 'put';
  targetDte: number;
  minDte: number;
  /** The rule's delta target (0.3 for 30 delta), when it picks by delta. */
  delta?: number | undefined;
  maxSpreadPct: number;
  /** N931: the rule skips an expiry with no open interest yet, so the check does too. */
  skipNoOpenInterest?: boolean | undefined;
}): string | undefined {
  const { view } = input;
  const minDte = Math.max(1, input.minDte);
  const hasOi = (e: LiveChainExpiry) =>
    e.strikes.some((s) => ((input.right === 'call' ? s.call : s.put)?.openInterest ?? 0) > 0);
  // As the resolver: with no open interest anywhere, nothing tells a new expiry apart.
  const skipping = !!input.skipNoOpenInterest && view.expiries.some(hasOi);
  const expiry = view.expiries
    .map((e) => ({ e, dte: daysBetween(view.asOfDate, e.expiry) }))
    .filter((x) => x.dte >= minDte && (!skipping || hasOi(x.e)))
    .sort(
      (a, b) =>
        Math.abs(a.dte - input.targetDte) - Math.abs(b.dte - input.targetDte) || a.dte - b.dte,
    )[0]?.e;
  if (!expiry) return undefined;
  const sides = expiry.strikes.flatMap((s) => {
    const x = input.right === 'call' ? s.call : s.put;
    return x ? [{ strike: s.strike, side: x }] : [];
  });
  const distance = (s: { strike: number; side: LiveChainSide }) =>
    input.delta !== undefined && s.side.delta != null
      ? Math.abs(Math.abs(s.side.delta) - input.delta)
      : Math.abs(s.strike - view.underlyingPrice) / view.underlyingPrice;
  const near = [...sides].sort((a, b) => distance(a) - distance(b)).slice(0, START_CHECK_STRIKES);
  const spreads = near.flatMap((s) =>
    s.side.spreadPct !== null && s.side.spreadPct !== undefined ? [s.side.spreadPct] : [],
  );
  if (spreads.length === 0 || spreads.some((p) => p <= input.maxSpreadPct)) return undefined;
  const lo = Math.min(...spreads);
  const hi = Math.max(...spreads);
  const range = lo === hi ? `${lo.toFixed(2)}%` : `${lo.toFixed(2)}% to ${hi.toFixed(2)}%`;
  return (
    `${view.symbol}'s options are currently wider than the spread limit: the ${input.right}s ` +
    `near the pick on ${expiry.expiry} are ${range} of their mid (limit ${shownPct(input.maxSpreadPct)}%). ` +
    'Expect frequent sit-outs. This is a warning only; you can still start.'
  );
}
