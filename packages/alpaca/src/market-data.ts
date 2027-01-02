import { createHash } from 'node:crypto';
import {
  AUCTION_OPENS_MISSING_WARNING,
  AUCTION_OPENS_WARNING,
  nyDate,
  regularSession,
  UnsupportedBarRequestError,
  type Bar,
  type BarInterval,
  type BarRequest,
  type BarSeries,
  type HistoricalDataProvider,
  type LiveQuoteProvider,
  type PriceAdjustment,
  type Quote,
  type QuoteRequest,
} from '@tm/domain';
import Decimal from 'decimal.js';
import {
  AlpacaAuthError,
  AlpacaRateLimitError,
  AlpacaRequestError,
  BarsNotHeldError,
  AlpacaUnavailableError,
  type AlpacaClient,
} from './client';
import { fetchOpeningAuctions } from './auctions';
import { ALPACA_DATA_FEED } from './endpoints';
import type { AlpacaAccount, AlpacaBar, AlpacaBarsPage, AlpacaSnapshot } from './types';

/**
 * Alpaca market data (ADR 0017): live prices and historical bars from the
 * consolidated SIP feed (`ALPACA_DATA_FEED`), behind the same contracts as the
 * demo feed. The provider id stays `alpaca-iex`: it is stored on quotes and
 * data versions, so it names the provider, not the feed.
 */

export const ALPACA_QUOTE_SOURCE = 'alpaca-iex';

export function isRegularSessionOpen(at: Date): boolean {
  const session = regularSession(nyDate(at));
  if (!session) return false;
  const t = at.getTime();
  return t >= Date.parse(session.open) && t < Date.parse(session.close);
}

const iso = (t: string) => new Date(t).toISOString();
const isNotFound = (e: unknown) =>
  e instanceof AlpacaRequestError && [400, 404, 422].includes(e.status);

export function createAlpacaQuotes(
  client: AlpacaClient,
  options: { now?: () => Date } = {},
): LiveQuoteProvider {
  const now = options.now ?? (() => new Date());
  return {
    id: ALPACA_QUOTE_SOURCE,
    async latestQuote(ref): Promise<Quote | undefined> {
      let snap: AlpacaSnapshot;
      try {
        snap = await client.data<AlpacaSnapshot>(
          `/v2/stocks/${encodeURIComponent(ref.symbol)}/snapshot`,
          { feed: ALPACA_DATA_FEED },
        );
      } catch (e) {
        if (isNotFound(e)) return undefined;
        throw e;
      }
      return toQuote(ref, snap, now());
    },
    /** Up to SNAPSHOT_BATCH symbols a request (ADR 0087). */
    async latestQuotes(refs: readonly QuoteRequest[]): Promise<Map<string, Quote>> {
      const out = new Map<string, Quote>();
      const bySymbol = new Map<string, QuoteRequest[]>();
      for (const r of refs) bySymbol.set(r.symbol, [...(bySymbol.get(r.symbol) ?? []), r]);
      const symbols = [...bySymbol.keys()];
      for (let at = 0; at < symbols.length; at += SNAPSHOT_BATCH) {
        const batch = symbols.slice(at, at + SNAPSHOT_BATCH);
        const snaps = await client.data<Record<string, AlpacaSnapshot | null>>(
          '/v2/stocks/snapshots',
          { symbols: batch.join(','), feed: ALPACA_DATA_FEED },
        );
        const received = now();
        for (const symbol of batch) {
          const snap = snaps?.[symbol];
          if (!snap) continue;
          for (const ref of bySymbol.get(symbol) ?? []) {
            const q = toQuote(ref, snap, received);
            if (q) out.set(ref.instrumentId, q);
          }
        }
      }
      return out;
    },
  };
}

/** Symbols in one snapshots request (ADR 0087). */
export const SNAPSHOT_BATCH = 100;

/** A snapshot as the app's quote: the latest trade, else the quote's midpoint. */
function toQuote(ref: QuoteRequest, snap: AlpacaSnapshot, received: Date): Quote | undefined {
  const trade = snap.latestTrade;
  const quote = snap.latestQuote;
  if (!trade && !quote) return undefined;
  const bid = quote && quote.bp > 0 ? new Decimal(quote.bp) : undefined;
  const ask = quote && quote.ap > 0 ? new Decimal(quote.ap) : undefined;
  const last = trade ? new Decimal(trade.p) : bid && ask ? bid.plus(ask).div(2) : (bid ?? ask);
  if (!last) return undefined;
  const times = [trade?.t, quote?.t].filter((t): t is string => !!t).map(iso);
  const at = times.sort().at(-1);
  if (!at) return undefined;
  const quoted = quote ? Math.min(quote.as, quote.bs) : 0;
  const size = new Decimal(quoted > 0 ? quoted : (trade?.s ?? 1));
  return {
    instrumentId: ref.instrumentId,
    symbol: ref.symbol,
    bid: bid ?? last,
    ask: ask ?? last,
    last,
    size,
    at,
    receivedAt: received.toISOString(),
    source: ALPACA_QUOTE_SOURCE,
    marketOpen: isRegularSessionOpen(received),
  };
}

export interface AlpacaCheckResult {
  ok: boolean;
  entitlement: 'entitled' | 'not_entitled' | 'unknown';
  realtime: boolean;
  error?: string;
}

/**
 * A light check of a key for market data: the paper account answers and is
 * active, and the data API accepts the key. (A free-plan key passes this but
 * is refused recent SIP data, the app's feed since N609.)
 */
export async function checkAlpacaData(client: AlpacaClient): Promise<AlpacaCheckResult> {
  try {
    const account = await client.trading<AlpacaAccount>('GET', '/v2/account');
    if (account.status !== 'ACTIVE') {
      return {
        ok: false,
        entitlement: 'unknown',
        realtime: true,
        error: 'The Alpaca account is not active.',
      };
    }
    await client.data('/v2/stocks/meta/exchanges');
    return { ok: true, entitlement: 'entitled', realtime: true };
  } catch (e) {
    if (e instanceof AlpacaAuthError) {
      return {
        ok: false,
        entitlement: 'not_entitled',
        realtime: true,
        error: 'Alpaca refused the API key. Replace it under Stored API keys.',
      };
    }
    if (e instanceof AlpacaRequestError && e.status === 403) {
      return {
        ok: false,
        entitlement: 'not_entitled',
        realtime: true,
        error: 'This Alpaca key cannot read market data.',
      };
    }
    return { ok: false, entitlement: 'unknown', realtime: true, error: 'Alpaca is not reachable.' };
  }
}

/**
 * Hourly bars are asked as 30-minute bars and joined by clock hour (N847): Alpaca's own hourly
 * bar at 9:00 holds the trades from 9:00 to 9:30, before the market opens, so its open, high,
 * low and volume are not the 9:30 to 10:00 session's.
 */
const TIMEFRAMES: Record<BarInterval, string> = {
  // 1-minute bars (N945, ADR 0238): for rules that read them, on paper, live and in back tests.
  '1m': '1Min',
  '5m': '5Min',
  // N955: 15- and 30-minute bars as asked; 4-hour bars joined from 30-minute ones
  // (9:30-13:00 and 13:00 to the close); weekly bars joined from daily ones.
  '15m': '15Min',
  '30m': '30Min',
  '1h': '30Min',
  '4h': '30Min',
  '1d': '1Day',
  '1w': '1Day',
};
const STEP_MS: Partial<Record<BarInterval, number>> = {
  '1m': 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
};
/** Bar sizes joined here from Alpaca's smaller bars (N847, N955). */
const JOINED: ReadonlySet<BarInterval> = new Set(['1h', '4h', '1w']);
/** Bar sizes read from Alpaca's daily bars: one bar a session. */
const isDaily = (interval: BarInterval) => interval === '1d' || interval === '1w';
/** N955: a 4-hour bar's cut, minutes after the open (9:30 + 3½ h = 13:00 New York). */
const FOUR_HOUR_CUT_MS = 210 * 60_000;
/** The joined bars' parts: Alpaca's 30-minute bars. */
const HALF_HOUR_MS = 30 * 60_000;
/** The trading sessions of the Monday-to-Friday week a New York date is in (N955). */
function weekSessions(date: string): { first: string; last: string } | undefined {
  const d = new Date(`${date}T12:00:00Z`);
  const monday = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000);
  let first: string | undefined;
  let last: string | undefined;
  for (let i = 0; i < 5; i++) {
    const day = new Date(monday.getTime() + i * 86_400_000).toISOString().slice(0, 10);
    if (!regularSession(day)) continue;
    first ??= day;
    last = day;
  }
  return first && last ? { first, last } : undefined;
}
/** The first day asked of Alpaca: a weekly series starts at its first week's Monday (N955). */
function fetchFrom(req: BarRequest): string {
  if (req.interval !== '1w') return req.from;
  const d = new Date(`${req.from}T12:00:00Z`);
  return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
}
const ADJUSTMENTS: Record<PriceAdjustment, string> = {
  none: 'raw',
  split_only: 'split',
  split_and_dividend: 'all',
};
const HOUR = 3_600_000;
/** Pages one request may take, before it is refused: bars are never left out silently (N847). */
const MAX_PAGES = 1000;
const tooManyPages = () =>
  new UnsupportedBarRequestError(
    'Alpaca sent more bars than one request may read; ask for fewer days',
  );
/** Symbols in one multi-symbol bars request (ADR 0087); a day of 5-minute bars for 100 fits one page. */
export const BATCH_SYMBOLS = 100;

/**
 * Asks again when Alpaca throttles (waiting as long as it says, else 2 s, 4 s,
 * 8 s…) or is briefly unreachable, so a back test over hundreds of symbols
 * slows down to the key's limit instead of failing (v1.2 review).
 */
export async function withAlpacaRetries<T>(
  fn: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
  attempts = 8,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const limited = e instanceof AlpacaRateLimitError;
      const unavailable = e instanceof AlpacaUnavailableError && !(e instanceof AlpacaAuthError);
      if (!unavailable || attempt >= (limited ? attempts : 3) - 1) throw e;
      const backoff = 2000 * 2 ** Math.min(attempt, 4);
      const wait = limited && e.retryAfterMs !== undefined ? e.retryAfterMs + 250 : backoff;
      await sleep(Math.min(wait, 65_000));
    }
  }
}

export function createAlpacaHistory(
  client: AlpacaClient,
  options: {
    now?: () => Date;
    /** Wait out throttling and brief outages (back tests); otherwise fail at once. */
    patient?: boolean;
    sleep?: (ms: number) => Promise<void>;
    /**
     * Back tests (N663, ADR 0182): each day's first bar opens at the official
     * opening auction price instead of the first trade, adjusted like the bars.
     */
    openingAuctions?: boolean;
  } = {},
): HistoricalDataProvider {
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const call = <T>(fn: () => Promise<T>) => (options.patient ? withAlpacaRetries(fn, sleep) : fn());

  /** Raw bars for many symbols of one request shape, every page. */
  const fetchRaw = async (
    req: BarRequest,
    symbols: readonly string[],
  ): Promise<Map<string, AlpacaBar[]>> => {
    const raw = new Map<string, AlpacaBar[]>();
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const token = pageToken;
      const result = await call(() =>
        client.data<AlpacaBarsPage>('/v2/stocks/bars', barsQuery(req, symbols.join(','), token)),
      );
      for (const [symbol, bars] of Object.entries(result.bars ?? {}))
        raw.set(symbol, [...(raw.get(symbol) ?? []), ...(bars ?? [])]);
      if (!result.next_page_token) return raw;
      pageToken = result.next_page_token;
    }
    throw tooManyPages();
  };

  /**
   * Each symbol's official open by date, on the request's adjustment: the
   * auction price times the day's adjustment factor, read as adjusted over
   * unadjusted close of the same bar. Undefined when Alpaca gives no auctions.
   */
  const auctionOpens = async (
    req: BarRequest,
    symbols: readonly string[],
    adjusted: Map<string, AlpacaBar[]>,
  ): Promise<Auctions | undefined> => {
    if (!options.openingAuctions) return undefined;
    try {
      const auctions = await fetchOpeningAuctions(client, symbols, fetchFrom(req), req.to, call);
      if (req.adjustment === 'none') return { opens: auctions };
      const unadjusted = await fetchRaw({ ...req, adjustment: 'none' }, symbols);
      const out = new Map<string, Map<string, number>>();
      for (const [symbol, byDate] of auctions) {
        const rawAt = new Map((unadjusted.get(symbol) ?? []).map((b) => [b.t, b.c]));
        const factors = new Map<string, number>();
        for (const b of adjusted.get(symbol) ?? []) {
          const day = barDate(req, b.t);
          const rawClose = rawAt.get(b.t);
          if (factors.has(day) || !rawClose || !(rawClose > 0)) continue;
          factors.set(day, b.c / rawClose);
        }
        const opens = new Map<string, number>();
        for (const [day, price] of byDate) {
          const factor = factors.get(day);
          if (factor !== undefined) opens.set(day, Number((price * factor).toFixed(6)));
        }
        out.set(symbol, opens);
      }
      return { opens: out };
    } catch (e) {
      if (e instanceof AlpacaRateLimitError) throw e;
      // Not on the plan (403) or not answered: the first trade stays the open, and the run says so.
      return undefined;
    }
  };
  const opensFor = (auctions: Auctions | undefined, symbol: string) =>
    options.openingAuctions
      ? {
          opens: auctions?.opens.get(symbol),
          asked: auctions !== undefined,
        }
      : undefined;
  const getBars = async (req: BarRequest): Promise<BarSeries> => {
    const problem = requestProblem(req);
    if (problem) throw problem;
    const raw: AlpacaBar[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      let result: AlpacaBarsPage;
      try {
        const token = pageToken;
        result = await call(() =>
          client.data<AlpacaBarsPage>('/v2/stocks/bars', barsQuery(req, req.symbol, token)),
        );
      } catch (e) {
        if (e instanceof BarsNotHeldError) throw new UnsupportedBarRequestError(e.message);
        if (isNotFound(e)) {
          throw new UnsupportedBarRequestError(`Alpaca has no bars for ${req.symbol}`);
        }
        throw e;
      }
      raw.push(...(result.bars[req.symbol] ?? []));
      if (!result.next_page_token) break;
      if (page === MAX_PAGES - 1) throw tooManyPages();
      pageToken = result.next_page_token;
    }
    const opens = await auctionOpens(req, [req.symbol], new Map([[req.symbol, raw]]));
    return toSeries(req, raw, now().getTime(), opensFor(opens, req.symbol));
  };
  return {
    id: 'alpaca-iex',
    intervals: ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w'],
    getBars,
    /**
     * Up to BATCH_SYMBOLS symbols a request (ADR 0087): a stock group's newest
     * bars take a few requests instead of one per member. A batch Alpaca
     * refuses as a whole is asked again one symbol at a time, so one bad
     * symbol only fails itself.
     */
    async getBarsMany(requests: readonly BarRequest[]): Promise<(BarSeries | Error)[]> {
      const out: (BarSeries | Error)[] = new Array(requests.length);
      const groups = new Map<string, number[]>();
      for (const [i, req] of requests.entries()) {
        const problem = requestProblem(req);
        if (problem) {
          out[i] = problem;
          continue;
        }
        const k = [req.interval, req.adjustment, req.from, req.to].join('|');
        groups.set(k, [...(groups.get(k) ?? []), i]);
      }
      for (const indexes of groups.values()) {
        for (let at = 0; at < indexes.length; at += BATCH_SYMBOLS) {
          const batch = indexes.slice(at, at + BATCH_SYMBOLS);
          const first = requests[batch[0] as number] as BarRequest;
          const symbols = [...new Set(batch.map((i) => (requests[i] as BarRequest).symbol))];
          const raw = new Map<string, AlpacaBar[]>();
          try {
            let pageToken: string | undefined;
            for (let page = 0; page < MAX_PAGES; page++) {
              const token = pageToken;
              const result = await call(() =>
                client.data<AlpacaBarsPage>(
                  '/v2/stocks/bars',
                  barsQuery(first, symbols.join(','), token),
                ),
              );
              for (const [symbol, bars] of Object.entries(result.bars ?? {}))
                raw.set(symbol, [...(raw.get(symbol) ?? []), ...(bars ?? [])]);
              if (!result.next_page_token) break;
              // Read one symbol at a time below, each with pages of its own.
              if (page === MAX_PAGES - 1) throw tooManyPages();
              pageToken = result.next_page_token;
            }
          } catch (e) {
            // Throttled or unreachable: every series of the batch fails alike.
            if (e instanceof AlpacaUnavailableError) {
              for (const i of batch) out[i] = e;
              continue;
            }
            // Refused (e.g. a symbol Alpaca doesn't know): one at a time.
            for (const i of batch) {
              try {
                out[i] = await getBars(requests[i] as BarRequest);
              } catch (error) {
                out[i] = error instanceof Error ? error : new Error(String(error));
              }
            }
            continue;
          }
          let opens: Auctions | undefined;
          try {
            opens = await auctionOpens(first, symbols, raw);
          } catch (e) {
            for (const i of batch) out[i] = e instanceof Error ? e : new Error(String(e));
            continue;
          }
          const cutoff = now().getTime();
          for (const i of batch) {
            const req = requests[i] as BarRequest;
            out[i] = toSeries(req, raw.get(req.symbol) ?? [], cutoff, opensFor(opens, req.symbol));
          }
        }
      }
      return out;
    },
  };
}

/** Each symbol's official opens by date. */
interface Auctions {
  opens: Map<string, Map<string, number>>;
}

/** Why Alpaca can't answer a request, before asking. */
function requestProblem(req: BarRequest): Error | undefined {
  if (!TIMEFRAMES[req.interval])
    return new UnsupportedBarRequestError(`Alpaca bars here are not served at ${req.interval}`);
  if (req.from > req.to)
    return new UnsupportedBarRequestError('The start date is after the end date');
  return undefined;
}

function barsQuery(req: BarRequest, symbols: string, pageToken: string | undefined) {
  return {
    symbols,
    timeframe: TIMEFRAMES[req.interval],
    start: `${fetchFrom(req)}T00:00:00Z`,
    end: new Date(Date.parse(`${req.to}T00:00:00Z`) + 2 * 86_400_000).toISOString(),
    adjustment: ADJUSTMENTS[req.adjustment],
    feed: ALPACA_DATA_FEED,
    limit: 10_000,
    sort: 'asc',
    page_token: pageToken,
  };
}

/** The New York trading date an Alpaca bar belongs to. */
function barDate(req: BarRequest, t: string): string {
  const start = Date.parse(t);
  return nyDate(new Date(isDaily(req.interval) ? start + 12 * HOUR : start));
}

/**
 * Alpaca's bars as the app's: regular-session bars that have ended by
 * `cutoff`. With `auction`, each day's first bar opens at the official
 * opening auction price where there is one (N663).
 */
export { AUCTION_OPENS_MISSING_WARNING, AUCTION_OPENS_WARNING };

function toSeries(
  req: BarRequest,
  raw: readonly AlpacaBar[],
  cutoff: number,
  auction?: {
    opens: Map<string, number> | undefined;
    asked: boolean;
  },
): BarSeries {
  const warnings: string[] = [];
  if (auction) warnings.push(auction.asked ? AUCTION_OPENS_WARNING : AUCTION_OPENS_MISSING_WARNING);
  const replaced: [string, number][] = [];
  if (req.interval === '1h') {
    warnings.push('Hourly bars follow clock hours; the first one each day covers 9:30–10:00');
  }
  if (req.interval === '4h') {
    warnings.push('4-hour bars cover 9:30–13:00 and 13:00 to the close; a half day has one');
  }
  if (req.interval === '1w') {
    warnings.push("Weekly bars join each week's sessions and count once its last session closes");
  }
  if (req.session === 'extended') {
    warnings.push('Alpaca bars here cover the regular session only');
  }
  const bars: Bar[] = [];
  /**
   * N1002: the distinct 30-minute starts each joined hourly or 4-hour bar was made from. Distinct,
   * so two bars with the same start (a repeated bar) can never stand in for a missing half hour.
   */
  const parts: Set<number>[] = [];
  for (const b of raw) {
    const start = Date.parse(b.t);
    const date = nyDate(new Date(isDaily(req.interval) ? start + 12 * HOUR : start));
    const session = regularSession(date);
    if (!session) continue;
    const open = Date.parse(session.open);
    const close = Date.parse(session.close);
    let from: number;
    let to: number;
    if (req.interval === '1w') {
      // N955: Monday to Friday; the bar ends at the week's last close, whatever the run reads.
      const week = weekSessions(date);
      const first = week && regularSession(week.first);
      const last = week && regularSession(week.last);
      if (!week || !first || !last || week.last < req.from || week.last > req.to) continue;
      from = Date.parse(first.open);
      to = Date.parse(last.close);
    } else if (date < req.from || date > req.to) {
      continue;
    } else if (req.interval === '1d') {
      from = open;
      to = close;
    } else if (req.interval === '4h') {
      if (start < open || start >= close) continue;
      const cut = open + FOUR_HOUR_CUT_MS;
      from = start < cut ? open : cut;
      to = start < cut ? Math.min(cut, close) : close;
    } else {
      // A bar that starts before the open holds trades from before it: never the session's.
      if (start < open || start >= close) continue;
      // Hourly: the clock hour this half hour is in, within the session (N847).
      const step = req.interval === '1h' ? HOUR : (STEP_MS[req.interval] ?? 5 * 60_000);
      const bucket = Math.floor(start / step) * step;
      from = Math.max(bucket, open);
      to = Math.min(bucket + step, close);
    }
    if (to > cutoff) continue;
    let o = b.o;
    let h = b.h;
    let l = b.l;
    // Each session's first bar opens at the auction (N663), before bars are joined (N955).
    const official =
      isDaily(req.interval) || start === open ? auction?.opens?.get(date) : undefined;
    if (official !== undefined) {
      o = official;
      h = Math.max(h, o);
      l = Math.min(l, o);
      replaced.push([date, o]);
    }
    const last = bars.at(-1);
    if (JOINED.has(req.interval) && last && Date.parse(last.start) === from) {
      last.high = Decimal.max(last.high, h);
      last.low = Decimal.min(last.low, l);
      last.close = new Decimal(b.c);
      last.volume = last.volume.plus(b.v);
      (parts[bars.length - 1] ??= new Set()).add(start);
      continue;
    }
    parts[bars.length] = new Set([start]);
    bars.push({
      start: new Date(from).toISOString(),
      end: new Date(to).toISOString(),
      open: new Decimal(o),
      high: new Decimal(h),
      low: new Decimal(l),
      close: new Decimal(b.c),
      volume: new Decimal(b.v),
    });
  }
  // N1002: a joined bar that lacks a half hour (Alpaca sends none when nothing traded) says so.
  if (req.interval === '1h' || req.interval === '4h') {
    bars.forEach((bar, i) => {
      const expected = Math.round((Date.parse(bar.end) - Date.parse(bar.start)) / HALF_HOUR_MS);
      const missing = expected - (parts[i]?.size ?? 1);
      if (missing > 0) bar.partsMissing = missing;
    });
  }
  const digest = createHash('sha256')
    .update(
      JSON.stringify(
        replaced.length
          ? [req.symbol, req.interval, req.adjustment, raw, replaced]
          : [req.symbol, req.interval, req.adjustment, raw],
      ),
    )
    .digest('hex')
    .slice(0, 16);
  // N788: the version names the feed the bars came from (SIP since Dec 5, 2026), not
  // the quote provider's id, so a run's provenance can be read from it.
  return { bars, dataVersion: `alpaca-${ALPACA_DATA_FEED}-${digest}`, warnings };
}
