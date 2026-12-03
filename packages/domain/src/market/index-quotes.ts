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

export type StripState = 'delayed' | 'close' | 'unavailable';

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
