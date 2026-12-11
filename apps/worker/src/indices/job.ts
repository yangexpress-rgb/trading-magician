import { saveIndexSnapshot, setScanState, loadIndexSnapshots, type Database } from '@tm/db';
import {
  addCalibration,
  addDays,
  addEstimateGap,
  calibrationFactor,
  CBOE_QUOTE_HEADERS,
  CBOE_QUOTE_URL,
  dailyFigures,
  estimateBase,
  estimateFrom,
  estimateGapSummary,
  etfPrice,
  INDEX_ESTIMATE_POLL_MS,
  INDEX_ESTIMATE_PROXIES,
  type IndexEstimateBase,
  indexQuotesDue,
  IndexQuoteShapeError,
  nyDate,
  parseCboeQuote,
  regularSession,
  stripListings,
  type IndexSnapshot,
} from '@tm/domain';
import type { CboeProvider, Fetch } from '../cboe';

/**
 * The indices strip's poll (ADR 0146, N525), one small loop in the worker,
 * shared by everyone (not per person, as FNG):
 * - Cboe's delayed quotes for SPX, NDX and the VIX once a minute from the
 *   open to 15 minutes after the close on NYSE trading days, then one read
 *   20 minutes after the close for the official close; about 1,200 requests
 *   a trading day, none outside it. Browser-like headers (Yong's decision,
 *   2026-12-02); `quotes: false` (INDEX_QUOTES=off) sends none.
 * - Each index's daily figures (last close, 52-week range) from the same
 *   history its daily bars come from, refreshed every 30 minutes.
 * - Live SPX and NDX estimates from SPY and QQQ (N687, ADR 0190): every 5
 *   seconds in the regular session, the ETFs' latest SIP quote and trade
 *   times each index's close/ETF close ratio. Each Cboe quote is matched to the
 *   estimate of its minute and the gap kept per day, so the strip can say how
 *   close the estimate runs. `etfs` unset (INDEX_ESTIMATES=off, or no app
 *   Alpaca key) sends no request.
 * A failure keeps the last stored figures, records the error, and sets the
 * job's health; nothing else in the worker waits on it.
 */

export interface EtfPriceRead {
  trade: { price: number; time: string } | null;
  quote: { bid: number; ask: number; time: string } | null;
}

/** Where the estimates' ETF prices come from: the app's Alpaca key on SIP. */
export interface EtfPrices {
  latest(symbols: readonly string[]): Promise<Map<string, EtfPriceRead>>;
  /** Daily closes from `from` on, adjusted for splits and dividends, oldest first. */
  dailyCloses(
    symbols: readonly string[],
    from: string,
  ): Promise<Map<string, { date: string; close: number }[]>>;
}

export interface IndexJobOptions {
  db: Database;
  cboe: Pick<CboeProvider, 'dailyHistory'>;
  /** False: the kill switch, no quote requests at all. */
  quotes: boolean;
  fetch?: Fetch | undefined;
  quoteUrl?: string | undefined;
  /** Live estimates from SPY/QQQ (N687); unset sends no request. */
  etfs?: EtfPrices | undefined;
  logger: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
  now?: () => Date;
  timeoutMs?: number;
}

export interface IndexJobState {
  /** The New York day the after-close read was made. */
  finalOn: string;
  dailyAt: number;
  /** When Cboe's quotes were last read in the session (they are read once a minute). */
  quoteAt: number;
  /** Each index's ratio for the day (N687). */
  bases: Map<string, IndexEstimateBase>;
  /** Recent estimates per index, to match against Cboe's delayed quotes. */
  recent: Map<string, { at: number; value: number; raw: number }[]>;
  /** The Cboe quote time last matched per index, so one quote counts once. */
  matched: Map<string, string>;
}

export const newIndexJobState = (): IndexJobState => ({
  finalOn: '',
  dailyAt: 0,
  quoteAt: 0,
  bases: new Map(),
  recent: new Map(),
  matched: new Map(),
});

const DAILY_REFRESH_MS = 30 * 60_000;
const QUOTE_POLL_MS = 60_000;
/** Estimates kept for matching: Cboe's quotes are 15 minutes late. */
const RECENT_MS = 25 * 60_000;
/** A Cboe quote counts only against an estimate this close to its time. */
const MATCH_MS = 30_000;

const shortError = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 200);

const emptySnapshot = (): IndexSnapshot => ({
  quote: null,
  quoteFetchedAt: null,
  quoteError: null,
  daily: null,
  week52: null,
  dailyError: null,
});

/** One pass. Returns how many quotes were read. */
export async function runIndexPass(o: IndexJobOptions, state: IndexJobState): Promise<number> {
  const now = (o.now ?? (() => new Date()))();
  const fetchFn: Fetch = o.fetch ?? ((url, init) => fetch(url, init));
  const base = (o.quoteUrl ?? CBOE_QUOTE_URL).replace(/\/+$/, '');
  const today = nyDate(now);
  const t = now.getTime();
  const dueNow = o.quotes ? indexQuotesDue(now, state.finalOn === today) : null;
  const due = dueNow === 'session' && t - state.quoteAt < QUOTE_POLL_MS ? null : dueNow;
  const dailyDue = t - state.dailyAt >= DAILY_REFRESH_MS;
  const session = regularSession(today);
  const estimatesDue =
    !!o.etfs && !!session && t >= Date.parse(session.open) && t <= Date.parse(session.close);
  if (!due && !dailyDue && !estimatesDue) return 0;

  const stored = new Map((await loadIndexSnapshots(o.db)).map((r) => [r.symbol, r.snapshot]));
  let read = 0;
  const errors: string[] = [];
  const snaps = new Map<string, IndexSnapshot>();
  for (const listing of stripListings()) {
    const snap: IndexSnapshot = { ...emptySnapshot(), ...stored.get(listing.symbol) };
    if (dailyDue) {
      try {
        const h = await o.cboe.dailyHistory(listing.providerId, now);
        // Finished sessions only: a value for today before its close is not a close.
        const done = h.days.filter((d) => {
          const close = regularSession(d.date)?.close;
          return !!close && Date.parse(close) <= now.getTime();
        });
        Object.assign(snap, dailyFigures(done, h.closeOnly, h.source), { dailyError: null });
      } catch (e) {
        snap.dailyError = shortError(e);
        errors.push(`${listing.symbol} daily: ${snap.dailyError}`);
      }
    }
    if (due && listing.cboeQuoteId) {
      try {
        const res = await fetchFn(`${base}/${listing.cboeQuoteId}.json`, {
          headers: { ...CBOE_QUOTE_HEADERS },
          signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
        });
        if (!res.ok)
          throw new Error(
            res.status === 403
              ? 'Cboe refused the request (403, its bot check)'
              : `Cboe answered ${res.status}`,
          );
        let json: unknown;
        try {
          json = await res.json();
        } catch {
          throw new Error('Cboe answered with something that is not JSON');
        }
        snap.quote = parseCboeQuote(json);
        snap.quoteFetchedAt = now.toISOString();
        snap.quoteError = null;
        read++;
      } catch (e) {
        snap.quoteError =
          e instanceof IndexQuoteShapeError
            ? `Cboe's quote changed shape: ${e.message}`
            : e instanceof Error && e.name === 'TimeoutError'
              ? 'Cboe could not be reached (timed out)'
              : shortError(e);
        errors.push(`${listing.symbol} quote: ${snap.quoteError}`);
      }
    }
    snaps.set(listing.symbol, snap);
  }
  if (estimatesDue && o.etfs)
    await estimatePass(o.etfs, snaps, state, now, today, dailyDue, errors);
  matchGaps(snaps, state, o.logger);
  for (const [symbol, snap] of snaps) await saveIndexSnapshot(o.db, symbol, snap, now);
  if (dailyDue) state.dailyAt = t;
  if (due === 'session') state.quoteAt = t;
  if (due === 'final') state.finalOn = today;
  await setScanState(o.db, 'index_quotes', {
    status: errors.length ? 'failed' : 'done',
    lastRunAt: now,
    ...(errors.length ? {} : { lastOkAt: now }),
    lastError: errors.length ? errors.join('; ').slice(0, 500) : null,
    note:
      [
        o.quotes ? null : 'Quotes switched off (INDEX_QUOTES=off): daily figures only',
        o.etfs ? null : 'Live estimates off (INDEX_ESTIMATES=off or no app Alpaca key)',
      ]
        .filter(Boolean)
        .join('; ') || null,
  });
  if (errors.length) o.logger.warn({ errors }, 'index strip pass had failures');
  else if (due === 'final') {
    const gaps = Object.fromEntries(
      [...snaps].map(([symbol, snap]) => [
        symbol,
        {
          shown: estimateGapSummary(snap.estimateGaps),
          raw: estimateGapSummary(snap.estimateGapsRaw),
        },
      ]),
    );
    o.logger.info({ read, gaps }, 'index strip final read done');
  }
  return read;
}

/** Refreshes each proxied index's estimate (N687). Failures stay on the row and the job's health. */
async function estimatePass(
  etfs: EtfPrices,
  snaps: Map<string, IndexSnapshot>,
  state: IndexJobState,
  now: Date,
  today: string,
  dailyDue: boolean,
  errors: string[],
): Promise<void> {
  const pairs = [...snaps.keys()]
    .filter((s) => INDEX_ESTIMATE_PROXIES[s])
    .map((s) => [s, INDEX_ESTIMATE_PROXIES[s] as string] as const);
  if (pairs.length === 0) return;
  const etfSymbols = pairs.map(([, e]) => e);
  try {
    const stale = pairs.some(([s]) => {
      const b = state.bases.get(s);
      return !b || b.forDate !== today || b.ratioDate !== snaps.get(s)?.daily?.date;
    });
    if (stale || dailyDue) {
      const closes = await etfs.dailyCloses(etfSymbols, addDays(today, -14));
      for (const [s, etf] of pairs) {
        const daily = snaps.get(s)?.daily ?? null;
        const base = estimateBase(etf, daily, closes.get(etf) ?? [], today);
        if (base) state.bases.set(s, base);
        else state.bases.delete(s);
      }
    }
    const prices = await etfs.latest(etfSymbols);
    for (const [s, etf] of pairs) {
      const snap = snaps.get(s) as IndexSnapshot;
      const base = state.bases.get(s);
      const read = prices.get(etf);
      const price = read ? etfPrice(read.trade, read.quote) : null;
      if (!base) {
        snap.estimateError = `no ${etf} close on the index's last close day to build the ratio on`;
        errors.push(`${s} estimate: ${snap.estimateError}`);
        continue;
      }
      if (!price) {
        snap.estimateError = `no ${etf} price from Alpaca`;
        errors.push(`${s} estimate: ${snap.estimateError}`);
        continue;
      }
      const correction = calibrationFactor(snap.estimateCalibration, today);
      snap.estimate = {
        ...estimateFrom(base, price, now, correction),
        etfTrade:
          read?.trade && read.trade.price > 0
            ? { price: read.trade.price, at: new Date(read.trade.time).toISOString() }
            : null,
      };
      snap.estimateError = null;
      const list = (state.recent.get(s) ?? []).filter((r) => now.getTime() - r.at <= RECENT_MS);
      list.push({
        at: Date.parse(snap.estimate.etfAt),
        value: snap.estimate.value,
        raw: snap.estimate.rawValue ?? snap.estimate.value,
      });
      state.recent.set(s, list);
    }
  } catch (e) {
    const msg = shortError(e);
    for (const [s] of pairs) (snaps.get(s) as IndexSnapshot).estimateError = msg;
    errors.push(`estimates: ${msg}`);
  }
}

/**
 * Matches each new Cboe quote to the estimate nearest its time, adds the gaps
 * (shown and uncorrected, N687) and today's correction factor (N695), and logs
 * the match so the record can be read from the logs.
 */
function matchGaps(
  snaps: Map<string, IndexSnapshot>,
  state: IndexJobState,
  logger: IndexJobOptions['logger'],
): void {
  for (const [s, snap] of snaps) {
    const q = snap.quote;
    const recent = state.recent.get(s);
    if (!q || !recent?.length || state.matched.get(s) === q.lastTradeAt) continue;
    const at = Date.parse(q.lastTradeAt);
    let best: { at: number; value: number; raw: number } | undefined;
    for (const r of recent)
      if (
        Math.abs(r.at - at) <= MATCH_MS &&
        (!best || Math.abs(r.at - at) < Math.abs(best.at - at))
      )
        best = r;
    if (!best) continue;
    state.matched.set(s, q.lastTradeAt);
    const day = nyDate(q.lastTradeAt);
    snap.estimateGaps = addEstimateGap(snap.estimateGaps, day, best.value, q.last);
    snap.estimateGapsRaw = addEstimateGap(snap.estimateGapsRaw, day, best.raw, q.last);
    snap.estimateCalibration = addCalibration(snap.estimateCalibration, day, q.last / best.raw);
    logger.info(
      {
        symbol: s,
        quoteAt: q.lastTradeAt,
        official: q.last,
        shown: Number(best.value.toFixed(2)),
        raw: Number(best.raw.toFixed(2)),
        shownGapPct: Number((((best.value - q.last) / q.last) * 100).toFixed(4)),
        rawGapPct: Number((((best.raw - q.last) / q.last) * 100).toFixed(4)),
        correction: calibrationFactor(snap.estimateCalibration, day),
      },
      'index estimate matched to Cboe',
    );
  }
}

export interface IndexLoop {
  stop(): Promise<void>;
}

export function startIndexLoop(o: IndexJobOptions & { pollMs?: number }): IndexLoop {
  // Every 5 seconds with live estimates (Cboe is still read once a minute), else once a minute.
  const pollMs = o.pollMs ?? (o.etfs ? INDEX_ESTIMATE_POLL_MS : 60_000);
  const state = newIndexJobState();
  let running = true;
  let wake: (() => void) | undefined;
  const done = (async () => {
    while (running) {
      try {
        await runIndexPass(o, state);
      } catch (e) {
        o.logger.warn({ err: shortError(e) }, 'index strip pass failed');
      }
      if (!running) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  })();
  return {
    stop: async () => {
      running = false;
      wake?.();
      await done;
    },
  };
}
