import { addDays, nyDate, regularSession } from './calendar';
import { zonedWallTimeToIso } from '../time';
import { INDEX_LISTINGS, type CboeDay, type IndexListing } from './indices';
import { fngPublishInstant } from './sentiment';

/**
 * The indices strip (brief v0.1 as reviewed, N524–N526, ADR 0146): SPX, NDX
 * and the VIX with Cboe's 15-minute-delayed quotes during the session and
 * their daily figures otherwise. The quotes are display-only: no condition,
 * ranking or back test reads them; strategies keep reading finished daily
 * bars (ADR 0007), as they do for the VIX.
 *
 * Cboe serves the quote files to browsers only: a plain server request gets a
 * Cloudflare challenge (403). Yong's decision (2026-12-02): the worker may send
 * browser-like headers for them, on the same terms as CNN (ADR 0140): staging
 * and his own research only, with the launch check holding until a person has
 * read Cboe's terms. `INDEX_QUOTES=off` stops every request.
 */

/** Cboe's delayed-quote folder; one `<id>.json` per index (`_SPX.json`). */
export const CBOE_QUOTE_URL = 'https://cdn.cboe.com/api/global/delayed_quotes/quotes';

/** What Cboe's own page sends; a plain request is refused (ADR 0146). */
export const CBOE_QUOTE_HEADERS: Readonly<Record<string, string>> = {
  'user-agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  referer: 'https://www.cboe.com/',
  origin: 'https://www.cboe.com',
  accept: 'application/json',
};

/** Cboe's stated delay for index quotes. */
export const INDEX_QUOTE_DELAY_MIN = 15;
/** During the session, a quote older than this is stale (review §5 item 5). */
export const INDEX_QUOTE_STALE_MS = 30 * 60_000;
/** Polling runs to this long after the close; the data is 15 minutes late. */
export const INDEX_QUOTE_TAIL_MS = 15 * 60_000;
/** One last read this long after the close catches the official close. */
export const INDEX_QUOTE_FINAL_MS = 20 * 60_000;

/** The listings the strip shows, in its order. */
export const STRIP_SYMBOLS = ['SPX', 'NDX', 'VIX'] as const;

export const stripListings = (): IndexListing[] =>
  STRIP_SYMBOLS.map((s) => INDEX_LISTINGS.find((l) => l.symbol === s) as IndexListing);

export interface IndexQuote {
  last: number;
  change: number;
  changePct: number;
  open: number;
  high: number;
  low: number;
  prevClose: number;
  /** When the quoted value was struck (Cboe's New York time, as an instant). */
  lastTradeAt: string;
}

export class IndexQuoteShapeError extends Error {}

const finite = (v: unknown, name: string): number => {
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n))
    throw new IndexQuoteShapeError(`${name} is not a number`);
  return n;
};

/**
 * Reads one of Cboe's quote files: `{ timestamp, data: { current_price,
 * price_change, price_change_percent, open, high, low, prev_day_close,
 * last_trade_time } }`, `last_trade_time` written in New York time with no
 * zone. Volume is left out: Cboe writes 0 for every index (review §1).
 */
export function parseCboeQuote(json: unknown): IndexQuote {
  const root = json as { data?: unknown } | null;
  const d = (root && typeof root === 'object' && 'data' in root ? root.data : root) as Record<
    string,
    unknown
  > | null;
  if (!d || typeof d !== 'object') throw new IndexQuoteShapeError('no data object');
  const last = finite(d.current_price, 'current_price');
  if (last <= 0) throw new IndexQuoteShapeError('current_price is not positive');
  const wall = typeof d.last_trade_time === 'string' ? d.last_trade_time.slice(0, 19) : '';
  const at = zonedWallTimeToIso(wall, 'America/New_York');
  if (!at) throw new IndexQuoteShapeError('last_trade_time is not a New York time');
  return {
    last,
    change: finite(d.price_change, 'price_change'),
    changePct: finite(d.price_change_percent, 'price_change_percent'),
    open: finite(d.open, 'open'),
    high: finite(d.high, 'high'),
    low: finite(d.low, 'low'),
    prevClose: finite(d.prev_day_close, 'prev_day_close'),
    lastTradeAt: new Date(at).toISOString(),
  };
}

/** What the worker keeps per index for the strip (one row each, replaced in place). */
export interface IndexSnapshot {
  quote: IndexQuote | null;
  quoteFetchedAt: string | null;
  /** The last quote read's failure, kept until a read succeeds. */
  quoteError: string | null;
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
  /** Estimate vs Cboe's official value, one entry per New York day, newest last (N687). */
  estimateGaps?: EstimateGap[];
  /** The same for the uncorrected estimate, to show what the correction buys (N695). */
  estimateGapsRaw?: EstimateGap[];
  /** Today's official/estimate factors the correction is taken from (N695). */
  estimateCalibration?: EstimateCalibration | null;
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

/**
 * Whether the poll should read quotes now: every pass from the open to 15
 * minutes after the close on NYSE trading days, then one last read 20
 * minutes after the close (`finalDone` once it has happened today).
 */
export function indexQuotesDue(now: Date, finalDone: boolean): 'session' | 'final' | null {
  const session = regularSession(nyDate(now));
  if (!session) return null;
  const t = now.getTime();
  const open = Date.parse(session.open);
  const close = Date.parse(session.close);
  if (t >= open && t <= close + INDEX_QUOTE_TAIL_MS) return 'session';
  if (!finalDone && t >= close + INDEX_QUOTE_FINAL_MS && t < close + 3 * 3600_000) return 'final';
  return null;
}

export type StripState = 'live' | 'delayed' | 'close' | 'unavailable';

export interface StripRow {
  symbol: string;
  name: string;
  state: StripState;
  last: number | null;
  change: number | null;
  changePct: number | null;
  /** The quote's time (delayed) or the close's date (close, unavailable). */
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
  /** `live`: Cboe's official 15-minute delayed value beside the estimate, when fresh. */
  official: { last: number; at: string } | null;
  /** An ETF's own price (SPY, QQQ; N700), not an index: `live` = real time from the SIP feed. */
  etf?: boolean;
}

const pctChange = (last: number, prev: number | null) =>
  prev && prev > 0 ? { change: last - prev, changePct: ((last - prev) / prev) * 100 } : null;

/**
 * What one strip row shows at `now` (review §4):
 * - `delayed`: today's quote during the session, labelled with its time;
 * - `close`: the last close, labelled with its date: before the session's
 *   quotes start, after the close (today's final quote is today's close), on
 *   days the market is shut;
 * - `unavailable`: in the session, with no quote from today or one older
 *   than 30 minutes: the last close is shown, and says why.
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
    official: null,
  };
  const t = now.getTime();
  const today = nyDate(now);
  const session = regularSession(today);
  const q = snap?.quote ?? null;
  const quoteToday =
    !!q &&
    !!session &&
    nyDate(q.lastTradeAt) === today &&
    Date.parse(q.lastTradeAt) >= Date.parse(session.open);
  const inSession =
    !!session &&
    t >= Date.parse(session.open) &&
    t <= Date.parse(session.close) + INDEX_QUOTE_TAIL_MS;
  const daily = snap?.daily ?? null;

  const est = liveEstimate(snap?.estimate ?? null, now);
  if (est) {
    const age = q ? t - Date.parse(q.lastTradeAt) : Infinity;
    const officialFresh = !!q && quoteToday && age >= 0 && age <= INDEX_QUOTE_STALE_MS;
    Object.assign(row, {
      state: 'live',
      last: est.value,
      change: est.value - est.prevClose,
      changePct: ((est.value - est.prevClose) / est.prevClose) * 100,
      at: est.etfAt,
      date: today,
      proxy: est.etf,
      official: officialFresh && q ? { last: q.last, at: q.lastTradeAt } : null,
    });
    // The day range stays Cboe's official one (delayed); before its first quote there is none.
    if (officialFresh && q) Object.assign(row, { dayLow: q.low, dayHigh: q.high });
    if (row.low52 !== null && row.high52 !== null) {
      row.low52 = Math.min(row.low52, est.value, ...(officialFresh && q ? [q.low] : []));
      row.high52 = Math.max(row.high52, est.value, ...(officialFresh && q ? [q.high] : []));
    }
    return row;
  }

  if (q && quoteToday) {
    // After the session, only a quote struck at the close is the day's close.
    const fresh = inSession
      ? t - Date.parse(q.lastTradeAt) <= INDEX_QUOTE_STALE_MS
      : Date.parse(q.lastTradeAt) >= Date.parse((session as { close: string }).close) - 5 * 60_000;
    if (fresh) {
      const after = !inSession;
      Object.assign(row, {
        state: after ? 'close' : 'delayed',
        last: q.last,
        change: q.change,
        changePct: q.changePct,
        at: q.lastTradeAt,
        date: today,
        dayLow: q.low,
        dayHigh: q.high,
      });
      // The year's range takes in today's high and low once quotes are in.
      if (row.low52 !== null && row.high52 !== null && daily && daily.date < today) {
        row.low52 = Math.min(row.low52, q.low);
        row.high52 = Math.max(row.high52, q.high);
      }
      return row;
    }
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
    if (daily.closeOnly) row.dayRangeNote = 'range needs Cboe quotes';
    else Object.assign(row, { dayLow: daily.low, dayHigh: daily.high });
  }
  // In the session, 15 minutes after the open the first delayed quote is due.
  const quotesExpected =
    inSession && !!session && t >= Date.parse(session.open) + INDEX_QUOTE_STALE_MS;
  if (quotesExpected) row.state = 'unavailable';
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
    official: null,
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
 * index close when D is the previous session. Display only, like the quotes:
 * nothing a strategy, ranking or back test reads changes. The strip labels it
 * "≈ … est. from SPY" and shows Cboe's official delayed value beside it.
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
  /** The value shown: `rawValue × correction`. */
  value: number;
  /** ETF price × ratio, before the correction (N695); absent on older rows. */
  rawValue?: number;
  /** The factor from today's matches with Cboe's official value; 1 until there are enough. */
  correction?: number;
  /** How many matches the correction is taken from. */
  correctionN?: number;
  /** The ETF's last trade at that read, shown as its own price (N700); absent on older rows. */
  etfTrade?: { price: number; at: string } | null;
  fetchedAt: string;
}

/**
 * The correction (N695, Yong 2026-12-10: "refine the estimate after looking at
 * the records"). The ratio is fixed at yesterday's closes, but an ETF trades
 * at a small premium or discount to its index that moves through the day, and
 * a close-only or late index file can leave the ratio a little off. Each Cboe
 * quote, matched to the estimate made at its own time, gives
 * `official / estimate`. The median of today's last 10 such factors (at least
 * 3, each within ±1%) multiplies the live estimate. The factor is 15 minutes
 * old, so it removes the slow basis error and keeps the ETF's live moves.
 */
export interface EstimateCalibration {
  date: string;
  /** official / raw estimate, oldest first. */
  factors: number[];
}

export const CALIBRATION_MIN = 3;
export const CALIBRATION_WINDOW = 10;
export const CALIBRATION_MAX_ABS = 0.01;

/** Adds today's factor; a new day starts a new list. Factors past ±1% are dropped as bad data. */
export function addCalibration(
  cal: EstimateCalibration | null | undefined,
  date: string,
  factor: number,
): EstimateCalibration {
  const base = cal && cal.date === date ? cal.factors : [];
  if (!Number.isFinite(factor) || Math.abs(factor - 1) > CALIBRATION_MAX_ABS)
    return { date, factors: [...base] };
  return { date, factors: [...base, factor].slice(-CALIBRATION_WINDOW) };
}

/** Today's correction and how many factors it rests on; 1 with fewer than 3. */
export function calibrationFactor(
  cal: EstimateCalibration | null | undefined,
  date: string,
): { factor: number; n: number } {
  const f = cal && cal.date === date ? cal.factors : [];
  if (f.length < CALIBRATION_MIN) return { factor: 1, n: f.length };
  const sorted = [...f].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const factor =
    sorted.length % 2
      ? (sorted[mid] as number)
      : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  return { factor, n: f.length };
}

/** One day of estimate-vs-official readings (each Cboe quote matched to the estimate of its minute). */
export interface EstimateGap {
  date: string;
  n: number;
  /** Sum of (estimate − official) / official in %, and of its absolute value. */
  sumPct: number;
  sumAbsPct: number;
  maxAbsPct: number;
}

/** Days of gaps kept per index. */
export const ESTIMATE_GAP_DAYS = 10;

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
  correction: { factor: number; n: number } = { factor: 1, n: 0 },
): IndexEstimate {
  const raw = price.price * base.ratio;
  return {
    etf: base.etf,
    etfPrice: price.price,
    etfPriceKind: price.kind,
    etfAt: new Date(price.time).toISOString(),
    ratio: base.ratio,
    ratioDate: base.ratioDate,
    prevClose: base.prevClose,
    value: raw * correction.factor,
    rawValue: raw,
    correction: correction.factor,
    correctionN: correction.n,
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

/** Adds one estimate-vs-official reading to the day's gap record. */
export function addEstimateGap(
  gaps: readonly EstimateGap[] | undefined,
  date: string,
  estimate: number,
  official: number,
): EstimateGap[] {
  const pct = ((estimate - official) / official) * 100;
  const list = [...(gaps ?? [])];
  let day = list.at(-1);
  if (!day || day.date !== date) {
    day = { date, n: 0, sumPct: 0, sumAbsPct: 0, maxAbsPct: 0 };
    list.push(day);
  } else {
    day = { ...day };
    list[list.length - 1] = day;
  }
  day.n += 1;
  day.sumPct += pct;
  day.sumAbsPct += Math.abs(pct);
  day.maxAbsPct = Math.max(day.maxAbsPct, Math.abs(pct));
  return list.slice(-ESTIMATE_GAP_DAYS);
}

/** The strip's accuracy line for one index: the latest day with readings. */
export function estimateGapSummary(
  gaps: readonly EstimateGap[] | undefined,
): { date: string; n: number; meanAbsPct: number; maxAbsPct: number; meanPct: number } | null {
  const day = [...(gaps ?? [])].reverse().find((g) => g.n > 0);
  if (!day) return null;
  return {
    date: day.date,
    n: day.n,
    meanAbsPct: day.sumAbsPct / day.n,
    maxAbsPct: day.maxAbsPct,
    meanPct: day.sumPct / day.n,
  };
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
 * price read in the session, with its time. Null when there is no estimate.
 */
export function etfStripRow(snap: IndexSnapshot | null, now: Date): StripRow | null {
  const est = snap?.estimate ?? null;
  if (!est || !(est.ratio > 0) || !(est.prevClose > 0)) return null;
  const price =
    est.etfTrade && est.etfTrade.price > 0 ? est.etfTrade : { price: est.etfPrice, at: est.etfAt };
  const prev = est.prevClose / est.ratio;
  const moved = pctChange(price.price, prev);
  const live = !!liveEstimate(est, now);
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
    official: null,
    etf: true,
  };
}
