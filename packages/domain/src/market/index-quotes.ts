import { zonedWallTimeToIso } from '../time';
import { addDays, NYSE_ZONE, nyDate, regularSession } from './calendar';
import { INDEX_LISTINGS, type CboeDay, type IndexListing } from './indices';
import { fngPublishInstant } from './sentiment';

/**
 * The indices strip (brief v0.1 as reviewed, N524–N526, ADR 0146): SPX, NDX
 * and the VIX with their daily figures, and in the session live estimates of
 * SPX and NDX from SPY and QQQ (N687). All of it is display-only: no condition,
 * ranking or back test reads it; strategies keep reading finished daily
 * bars (ADR 0007), as they do for the VIX.
 *
 * Until December 2026 the strip also read Cboe's delayed quotes. Cboe serves
 * those to browsers only, and the owner turned the reader off on 2026-12-24
 * (N833, ADR 0218): no request the app sends poses as a browser.
 */

/** The listings the strip shows, in its order. */
export const STRIP_SYMBOLS = ['SPX', 'NDX', 'VIX'] as const;

export const stripListings = (): IndexListing[] =>
  STRIP_SYMBOLS.map((s) => INDEX_LISTINGS.find((l) => l.symbol === s) as IndexListing);

/** What the worker keeps per index for the strip (one row each, replaced in place). */
export interface IndexSnapshot {
  /** The last finished daily bar and the close before it. */
  daily: {
    date: string;
    open: number;
    high: number;
    low: number;
    close: number;
    prevClose: number | null;
    /** No open, high or low in the source (FRED, or Cboe's close-only S&P 500 file). */
    closeOnly: boolean;
    source: 'cboe' | 'fred';
  } | null;
  /** Over the year to `to`: highs and lows where the source has them, else closes. */
  week52: {
    low: number;
    high: number;
    from: string;
    to: string;
    basis: 'high_low' | 'closes';
  } | null;
  dailyError: string | null;
  /** The live estimate from the index's ETF (N687, ADR 0190); absent on older rows. */
  estimate?: IndexEstimate | null;
  estimateError?: string | null;
  /**
   * The ETF's latest pre-market trade (N942): read from 4:00 New York to the open on a
   * trading day, kept apart from `estimate` so the evening's after-hours estimate stays
   * for the index row until its official close arrives. Absent on older rows.
   */
  preMarket?: EtfPreMarket | null;
}

/** An ETF's pre-market price (N942), its change measured from the last regular close. */
export interface EtfPreMarket {
  etf: string;
  price: number;
  /** When the trade was struck (UTC ISO). */
  at: string;
  /** The last regular session's 4 PM close; null when Alpaca's daily bar is not that day's. */
  prevClose: number | null;
  fetchedAt: string;
}

/** The daily figures from an index's history (oldest first). */
export function dailyFigures(
  days: readonly CboeDay[],
  closeOnly: boolean,
  source: 'cboe' | 'fred',
): Pick<IndexSnapshot, 'daily' | 'week52'> {
  const last = days.at(-1);
  if (!last) return { daily: null, week52: null };
  const prev = days.at(-2);
  const flat = closeOnly || source === 'fred';
  const from = addDays(last.date, -365);
  let low = Infinity;
  let high = -Infinity;
  let first = last.date;
  for (let i = days.length - 1; i >= 0; i--) {
    const d = days[i] as CboeDay;
    if (d.date <= from) break;
    first = d.date;
    low = Math.min(low, Number(flat ? d.close : d.low));
    high = Math.max(high, Number(flat ? d.close : d.high));
  }
  return {
    daily: {
      date: last.date,
      open: Number(last.open),
      high: Number(last.high),
      low: Number(last.low),
      close: Number(last.close),
      prevClose: prev ? Number(prev.close) : null,
      closeOnly: flat,
      source,
    },
    week52: { low, high, from: first, to: last.date, basis: flat ? 'closes' : 'high_low' },
  };
}

/** In the session, an index with an ETF has its estimate by this long after the open. */
export const INDEX_ESTIMATE_GRACE_MS = 5 * 60_000;

/**
 * `estimate_close`: after a session's close and before the publisher's file has
 * that day's close, the estimate's last value in the session (N935).
 */
export type StripState = 'live' | 'estimate_close' | 'close' | 'unavailable';

export interface StripRow {
  symbol: string;
  name: string;
  state: StripState;
  last: number | null;
  change: number | null;
  changePct: number | null;
  /** The estimate's time (live) or the close's (close, unavailable). */
  at: string | null;
  date: string | null;
  dayLow: number | null;
  dayHigh: number | null;
  /** Why there is no day range: FRED and the close-only file have none. */
  dayRangeNote: string | null;
  low52: number | null;
  high52: number | null;
  basis52: 'high_low' | 'closes' | null;
  /** `live`: the ETF the estimate comes from (N687). */
  proxy: string | null;
  /** An ETF's own price (SPY, QQQ; N700), not an index: `live` = real time from the SIP feed. */
  etf?: boolean;
  /** `estimate_close` from an after-hours ETF price, read after the session's close (N935). */
  afterHours?: boolean;
  /** An ETF row's after-hours price, its change measured from that day's regular close (N937). */
  post?: boolean;
  /** An ETF row's pre-market price, its change measured from the last regular close (N942). */
  pre?: boolean;
}

const pctChange = (last: number, prev: number | null) =>
  prev && prev > 0 ? { change: last - prev, changePct: ((last - prev) / prev) * 100 } : null;

/**
 * What one strip row shows at `now` (review §4, N833):
 * - `live`: the estimate from the index's ETF, in the session;
 * - `estimate_close`: after the close, until the publisher's file has the day,
 *   the session's last estimate, labelled as an estimate with its time (N935);
 * - `close`: the last close the publisher's file has, labelled with its date.
 *   The VIX shows this all day: nothing stands in for it;
 * - `unavailable`: in the session, for an index that should have an estimate
 *   and has none: the last close is shown, and says why.
 * Nothing shows without its time or date.
 */
export function stripRow(listing: IndexListing, snap: IndexSnapshot | null, now: Date): StripRow {
  const row: StripRow = {
    symbol: listing.symbol,
    name: listing.displayName,
    state: 'close',
    last: null,
    change: null,
    changePct: null,
    at: null,
    date: null,
    dayLow: null,
    dayHigh: null,
    dayRangeNote: null,
    low52: snap?.week52?.low ?? null,
    high52: snap?.week52?.high ?? null,
    basis52: snap?.week52?.basis ?? null,
    proxy: null,
  };
  const t = now.getTime();
  const today = nyDate(now);
  const session = regularSession(today);
  const daily = snap?.daily ?? null;

  const est = liveEstimate(snap?.estimate ?? null, now);
  if (est) {
    Object.assign(row, {
      state: 'live',
      last: est.value,
      change: est.value - est.prevClose,
      changePct: ((est.value - est.prevClose) / est.prevClose) * 100,
      at: est.etfAt,
      date: today,
      proxy: est.etf,
    });
    row.dayRangeNote = 'no source for today’s range';
    if (row.low52 !== null && row.high52 !== null) {
      row.low52 = Math.min(row.low52, est.value);
      row.high52 = Math.max(row.high52, est.value);
    }
    return row;
  }

  const closing = closingEstimate(snap?.estimate ?? null, daily?.date ?? null, now);
  if (closing) {
    const estDay = nyDate(new Date(closing.etfAt));
    const afterHours = Date.parse(closing.etfAt) > Date.parse(regularSession(estDay)?.close ?? '');
    // N937 (Yong 2026-12-28: "4pm close every trading session is a reset point"): after hours
    // the change is from today's 4 PM close, estimated as the ETF's regular close × the ratio.
    const dayClose = closing.etfDayClose;
    const base =
      afterHours && dayClose && dayClose.date === estDay && dayClose.close > 0
        ? dayClose.close * closing.ratio
        : closing.prevClose;
    Object.assign(row, {
      state: 'estimate_close',
      last: closing.value,
      change: closing.value - base,
      changePct: ((closing.value - base) / base) * 100,
      at: closing.etfAt,
      date: estDay,
      proxy: closing.etf,
      afterHours,
    });
    row.dayRangeNote = 'no source for the day’s range';
    if (row.low52 !== null && row.high52 !== null) {
      row.low52 = Math.min(row.low52, closing.value);
      row.high52 = Math.max(row.high52, closing.value);
    }
    return row;
  }

  if (daily) {
    const moved = pctChange(daily.close, daily.prevClose);
    Object.assign(row, {
      last: daily.close,
      change: moved?.change ?? null,
      changePct: moved?.changePct ?? null,
      date: daily.date,
      at: regularSession(daily.date)?.close ?? null,
    });
    if (daily.closeOnly) row.dayRangeNote = 'the source has closes only';
    else Object.assign(row, { dayLow: daily.low, dayHigh: daily.high });
  }
  const estimateExpected =
    !!INDEX_ESTIMATE_PROXIES[listing.symbol] &&
    !!session &&
    t >= Date.parse(session.open) + INDEX_ESTIMATE_GRACE_MS &&
    t <= Date.parse(session.close);
  if (estimateExpected) row.state = 'unavailable';
  return row;
}

/**
 * The CNN Fear & Greed row under the VIX (N552): the app's stored daily
 * scores, one a day, never fetched live. Last is the latest stored day,
 * change is against the stored day before it, the year's range is over the
 * stored scores of the 365 days to it, and the row is dated by that day's
 * publication time. There is no day range: CNN publishes one score a day.
 * `days` is oldest first, as `[date, score]`.
 */
export function fngStripRow(days: readonly (readonly [string, number])[]): StripRow {
  const row: StripRow = {
    symbol: 'F&G',
    name: 'CNN Fear & Greed Index',
    state: 'close',
    last: null,
    change: null,
    changePct: null,
    at: null,
    date: null,
    dayLow: null,
    dayHigh: null,
    dayRangeNote: 'one score a day',
    low52: null,
    high52: null,
    basis52: null,
    proxy: null,
  };
  const last = days.at(-1);
  if (!last) return row;
  const [date, score] = last;
  const prev = days.at(-2);
  const moved = pctChange(score, prev ? prev[1] : null);
  const from = addDays(date, -365);
  let low = Infinity;
  let high = -Infinity;
  for (let i = days.length - 1; i >= 0; i--) {
    const d = days[i] as readonly [string, number];
    if (d[0] <= from) break;
    low = Math.min(low, d[1]);
    high = Math.max(high, d[1]);
  }
  return Object.assign(row, {
    last: score,
    change: moved?.change ?? null,
    changePct: moved?.changePct ?? null,
    date,
    at: fngPublishInstant(date),
    low52: low,
    high52: high,
  });
}

/**
 * Live SPX and NDX estimated from their ETFs (Yong's pick A, 2026-12-10, N687,
 * ADR 0190). Alpaca has no index levels, and real-time index licences cost
 * $99/mo for one person or about $2,500/mo for every member. SPY and QQQ trade
 * on the SIP feed the app already pays for, so:
 *
 *   ratio    = official index close on day D / ETF close on day D (dividend-adjusted)
 *   estimate = live ETF price × ratio
 *
 * D is the index's last finished session. The ETF close is read with
 * Alpaca's `all` adjustment, so on an ex-dividend morning the prior close is
 * already lowered by the dividend and the ratio stays right. The change is
 * against the previous session's ETF close × ratio, which is the official
 * index close when D is the previous session. Display only: nothing a
 * strategy, ranking or back test reads changes. The strip labels it "≈" and
 * "Estimate from SPY". It is not corrected during the day: the correction
 * (N695) needed Cboe's delayed quotes, which are no longer read (N833).
 */

/** Which ETF stands in for which index. The VIX has none. */
export const INDEX_ESTIMATE_PROXIES: Readonly<Record<string, string>> = { SPX: 'SPY', NDX: 'QQQ' };

/** An estimate not refreshed in this long is not shown. */
export const INDEX_ESTIMATE_STALE_MS = 2 * 60_000;

/** How often the worker refreshes the ETF prices in the session (Yong: every 5 seconds). */
export const INDEX_ESTIMATE_POLL_MS = 5_000;

/** The per-day ratio an estimate is built on. */
export interface IndexEstimateBase {
  etf: string;
  /** The day both closes are from. */
  ratioDate: string;
  indexClose: number;
  etfClose: number;
  ratio: number;
  /** The previous session's ETF close × ratio, in index points: the base for the change. */
  prevClose: number;
  /** The New York day this base is for. */
  forDate: string;
}

export interface IndexEstimate {
  etf: string;
  /** The ETF price used: the NBBO midpoint, or the last trade when the quote is unusable. */
  etfPrice: number;
  etfPriceKind: 'mid' | 'trade';
  /** When that price was struck (UTC ISO). */
  etfAt: string;
  ratio: number;
  ratioDate: string;
  prevClose: number;
  /** The value shown: ETF price × ratio. */
  value: number;
  /** The ETF's last trade at that read, shown as its own price (N700); absent on older rows. */
  etfTrade?: { price: number; at: string } | null;
  /** The ETF's regular close on its latest daily bar (N937): after hours its row is measured from it. */
  etfDayClose?: { date: string; close: number } | null;
  fetchedAt: string;
}

/**
 * The ratio for `today`: from the index's last finished close and the ETF's
 * (adjusted) close that day, with the previous session's ETF close for the
 * change. Null when either close is missing.
 */
export function estimateBase(
  etf: string,
  indexDaily: { date: string; close: number } | null,
  etfDays: readonly { date: string; close: number }[],
  today: string,
): IndexEstimateBase | null {
  if (!indexDaily || !(indexDaily.close > 0)) return null;
  const same = etfDays.find((d) => d.date === indexDaily.date);
  const prev = [...etfDays].reverse().find((d) => d.date < today);
  if (!same || !(same.close > 0) || !prev || !(prev.close > 0)) return null;
  const ratio = indexDaily.close / same.close;
  return {
    etf,
    ratioDate: indexDaily.date,
    indexClose: indexDaily.close,
    etfClose: same.close,
    ratio,
    prevClose: prev.close * ratio,
    forDate: today,
  };
}

/** Bid/ask midpoint when both sides are there and the spread is under 0.1%, else the trade. */
export function etfPrice(
  trade: { price: number; time: string } | null,
  quote: { bid: number; ask: number; time: string } | null,
): { price: number; kind: 'mid' | 'trade'; time: string } | null {
  if (quote && quote.bid > 0 && quote.ask >= quote.bid) {
    const mid = (quote.bid + quote.ask) / 2;
    if ((quote.ask - quote.bid) / mid <= 0.001)
      return { price: mid, kind: 'mid', time: quote.time };
  }
  if (trade && trade.price > 0) return { price: trade.price, kind: 'trade', time: trade.time };
  return null;
}

export function estimateFrom(
  base: IndexEstimateBase,
  price: { price: number; kind: 'mid' | 'trade'; time: string },
  fetchedAt: Date,
): IndexEstimate {
  return {
    etf: base.etf,
    etfPrice: price.price,
    etfPriceKind: price.kind,
    etfAt: new Date(price.time).toISOString(),
    ratio: base.ratio,
    ratioDate: base.ratioDate,
    prevClose: base.prevClose,
    value: price.price * base.ratio,
    fetchedAt: fetchedAt.toISOString(),
  };
}

/**
 * The estimate the strip may show at `now`: in today's regular session only
 * (the official index is not calculated outside it), refreshed in the last
 * two minutes, priced today after the open, and built on an earlier day's close.
 */
export function liveEstimate(est: IndexEstimate | null, now: Date): IndexEstimate | null {
  if (!est) return null;
  const today = nyDate(now);
  const session = regularSession(today);
  if (!session) return null;
  const t = now.getTime();
  const open = Date.parse(session.open);
  if (t < open || t > Date.parse(session.close)) return null;
  if (t - Date.parse(est.fetchedAt) > INDEX_ESTIMATE_STALE_MS) return null;
  if (Date.parse(est.etfAt) < open || !(est.ratioDate < today)) return null;
  if (!(est.value > 0) || !(est.prevClose > 0)) return null;
  return est;
}

/** How close to the session's close the last estimate must be read to stand in for it (N935). */
export const INDEX_CLOSING_ESTIMATE_WINDOW_MS = 5 * 60_000;

/**
 * When SPY and QQQ stop trading after the session (20:00 New York): until then, and until
 * the index's file has the day's close, the worker keeps estimating every 5 seconds from
 * their after-hours prices (Yong 2026-12-28, N935).
 */
export const INDEX_AFTER_HOURS_END = '20:00';

/** The instant after-hours trading ends on `date` (New York). */
export function afterHoursEnd(date: string): number {
  return Date.parse(zonedWallTimeToIso(`${date}T${INDEX_AFTER_HOURS_END}:00`, NYSE_ZONE) ?? '');
}

/** When pre-market trading starts on a trading day (New York), as the watch list (N942). */
export const INDEX_PRE_MARKET_START = '04:00';

/** Whether `now` is in a trading day's pre-market: from 4:00 New York to the open (N942). */
export function inPreMarket(now: Date): boolean {
  const today = nyDate(now);
  const session = regularSession(today);
  if (!session) return false;
  const start = Date.parse(
    zonedWallTimeToIso(`${today}T${INDEX_PRE_MARKET_START}:00`, NYSE_ZONE) ?? '',
  );
  const t = now.getTime();
  return t >= start && t < Date.parse(session.open);
}

/** The date of the latest regular session that has closed at or before `now`. */
export function lastClosedSession(now: Date): string | undefined {
  const t = now.getTime();
  let date = nyDate(now);
  for (let i = 0; i < 15; i++) {
    const s = regularSession(date);
    if (s && Date.parse(s.close) <= t) return date;
    date = addDays(date, -1);
  }
  return undefined;
}

/**
 * The estimate the strip shows after a session's close (N935): the last one
 * read in the latest closed session, while the index's file has no close for
 * that day yet (Cboe's and FRED's files have it hours later, FRED's NDX the
 * next morning). The worker keeps it moving after hours from SPY's and QQQ's
 * after-hours prices until 20:00 or until the file has the day. Null once the
 * file has the day, or when the estimate is from an earlier session, read more
 * than 5 minutes before that session's close (the worker stopped reading), or
 * built on that day's own close.
 */
export function closingEstimate(
  est: IndexEstimate | null,
  dailyDate: string | null,
  now: Date,
): IndexEstimate | null {
  if (!est || !(est.value > 0) || !(est.prevClose > 0)) return null;
  const day = lastClosedSession(now);
  if (!day) return null;
  const session = regularSession(day);
  if (!session) return null;
  // A session open now is liveEstimate's to show.
  const today = regularSession(nyDate(now));
  if (today && now.getTime() >= Date.parse(today.open) && now.getTime() < Date.parse(today.close))
    return null;
  const at = Date.parse(est.etfAt);
  // Read in the session's last minutes or after hours (N935): an earlier one is not the day's close.
  const close = Date.parse(session.close);
  if (!(at >= close - INDEX_CLOSING_ESTIMATE_WINDOW_MS) || at > afterHoursEnd(day) + 60_000)
    return null;
  if (nyDate(new Date(est.etfAt)) !== day || !(est.ratioDate < day)) return null;
  if (dailyDate !== null && dailyDate >= day) return null;
  return est;
}

/** The ETFs' own names, for their rows beside the indices (N700). */
export const ETF_NAMES: Readonly<Record<string, string>> = {
  SPY: 'SPDR S&P 500 ETF Trust',
  QQQ: 'Invesco QQQ Trust',
};

/**
 * The row of an index's ETF (SPY for SPX, QQQ for NDX) from the index's stored
 * estimate (N700, Yong 2026-12-10): the worker already reads the ETF's real-time
 * SIP price every 5 seconds for the estimate, so the ETF's own price costs no
 * extra request. Last is the last trade (the NBBO midpoint when no trade came
 * back); the change is against the ETF's previous close (the estimate's base
 * divided by its ratio). `live` while the estimate is live; otherwise the last
 * price read, with its time; after hours (`post`) its change is from that
 * day's regular close, as the watch list's Post (N937). Null when there is no estimate.
 */
export function etfStripRow(snap: IndexSnapshot | null, now: Date): StripRow | null {
  const raw = snap?.estimate ?? null;
  const est = raw && raw.ratio > 0 && raw.prevClose > 0 ? raw : null;
  const price = est
    ? est.etfTrade && est.etfTrade.price > 0
      ? est.etfTrade
      : { price: est.etfPrice, at: est.etfAt }
    : null;
  const live = !!est && !!liveEstimate(est, now);
  // N942 (Yong 2026-12-29: rows stuck at 7:59 PM the next morning): from 4:00 the worker
  // reads the ETF's pre-market trades; the newest of those and the estimate's price wins.
  const pre = snap?.preMarket ?? null;
  if (
    pre &&
    pre.price > 0 &&
    !live &&
    (!price || Date.parse(pre.at) > Date.parse(price.at)) &&
    nyDate(new Date(pre.at)) === nyDate(now)
  )
    return preMarketRow(pre);
  if (!est || !price) return null;
  // N937 (Yong 2026-12-28): after the close the row reads like the watch list's Post, the
  // after-hours move from that day's regular close.
  const tradeDay = nyDate(new Date(price.at));
  const close = regularSession(tradeDay)?.close;
  const dayClose = est.etfDayClose;
  const post =
    !live &&
    !!close &&
    Date.parse(price.at) > Date.parse(close) &&
    !!dayClose &&
    dayClose.date === tradeDay &&
    dayClose.close > 0;
  const prev = post ? (dayClose as { close: number }).close : est.prevClose / est.ratio;
  const moved = pctChange(price.price, prev);
  return {
    symbol: est.etf,
    name: ETF_NAMES[est.etf] ?? est.etf,
    state: live ? 'live' : 'close',
    last: price.price,
    change: moved?.change ?? null,
    changePct: moved?.changePct ?? null,
    at: price.at,
    date: nyDate(new Date(price.at)),
    dayLow: null,
    dayHigh: null,
    dayRangeNote: null,
    low52: null,
    high52: null,
    basis52: null,
    proxy: null,
    etf: true,
    ...(post ? { post: true } : {}),
  };
}

/** An ETF row from its pre-market trade (N942): "Pre", change from the last regular close. */
function preMarketRow(pre: EtfPreMarket): StripRow {
  const moved = pctChange(pre.price, pre.prevClose);
  return {
    symbol: pre.etf,
    name: ETF_NAMES[pre.etf] ?? pre.etf,
    state: 'close',
    last: pre.price,
    change: moved?.change ?? null,
    changePct: moved?.changePct ?? null,
    at: pre.at,
    date: nyDate(new Date(pre.at)),
    dayLow: null,
    dayHigh: null,
    dayRangeNote: null,
    low52: null,
    high52: null,
    basis52: null,
    proxy: null,
    etf: true,
    pre: true,
  };
}
