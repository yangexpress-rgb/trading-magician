import { saveIndexSnapshot, setScanState, loadIndexSnapshots, type Database } from '@tm/db';
import {
  addDays,
  dailyFigures,
  estimateBase,
  estimateFrom,
  etfPrice,
  INDEX_ESTIMATE_POLL_MS,
  INDEX_ESTIMATE_PROXIES,
  type IndexEstimateBase,
  afterHoursEnd,
  inPreMarket,
  lastClosedSession,
  nyDate,
  regularSession,
  stripListings,
  type IndexSnapshot,
} from '@tm/domain';
import type { CboeProvider } from '../cboe';
import { setupRuns } from '../setup-runs';

/**
 * The indices strip's poll (ADR 0146, N525), one small loop in the worker,
 * shared by everyone (not per person, as FNG):
 * - Each index's daily figures (last close, 52-week range) from the same
 *   history its daily bars come from, refreshed every 30 minutes; the file is
 *   downloaded again every 30 minutes while it lacks the last closed session (N935).
 * - Live SPX and NDX estimates from SPY and QQQ (N687, ADR 0190): every 5
 *   seconds in the regular session, the ETFs' latest SIP quote and trade
 *   times each index's close/ETF close ratio; after the close, from their
 *   after-hours prices until 20:00 or until the index's file has the day
 *   (N935, Yong 2026-12-28). `etfs` unset
 *   (INDEX_ESTIMATES=off, or no app Alpaca key) sends no request.
 * Cboe's delayed quotes are no longer read (N833, ADR 0218). A row stored
 * before keeps its last quote and gap record in the database, unread.
 * A failure keeps the last stored figures, records the error, and sets the
 * job's health; nothing else in the worker waits on it.
 */

export interface EtfPriceRead {
  trade: { price: number; time: string } | null;
  /** The latest daily bar's close and New York date (N937); absent from older stand-ins. */
  dayClose?: { date: string; close: number } | null;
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
  /** Live estimates from SPY/QQQ (N687); unset sends no request. */
  etfs?: EtfPrices | undefined;
  logger: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
  now?: () => Date;
}

export interface IndexJobState {
  dailyAt: number;
  /** Each index's ratio for the day (N687). */
  bases: Map<string, IndexEstimateBase>;
}

export const newIndexJobState = (): IndexJobState => ({
  dailyAt: 0,
  bases: new Map(),
});

const DAILY_REFRESH_MS = 30 * 60_000;

const shortError = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 200);

const emptySnapshot = (): IndexSnapshot => ({
  daily: null,
  week52: null,
  dailyError: null,
});

/** One pass: reads what is due, stores it, and records the job's health. */
export async function runIndexPass(o: IndexJobOptions, state: IndexJobState): Promise<void> {
  const now = (o.now ?? (() => new Date()))();
  const today = nyDate(now);
  const t = now.getTime();
  const dailyDue = t - state.dailyAt >= DAILY_REFRESH_MS;
  const session = regularSession(today);
  const inSession = !!session && t >= Date.parse(session.open) && t <= Date.parse(session.close);
  // After the close, until 20:00 (N935): only while an estimated index's file lacks today.
  const afterHours = !!session && t > Date.parse(session.close) && t <= afterHoursEnd(today);
  // From 4:00 to the open (N942): the ETFs' pre-market trades for their own rows.
  const preMarket = inPreMarket(now);
  if (!dailyDue && !(o.etfs && (inSession || afterHours || preMarket))) return;

  const stored = new Map((await loadIndexSnapshots(o.db)).map((r) => [r.symbol, r.snapshot]));
  const errors: string[] = [];
  const snaps = new Map<string, IndexSnapshot>();
  const closedDay = lastClosedSession(now);
  for (const listing of stripListings()) {
    const snap: IndexSnapshot = { ...emptySnapshot(), ...stored.get(listing.symbol) };
    if (dailyDue) {
      try {
        // N935: while the stored figures lack the latest closed session, a copy downloaded
        // before this pass's interval is too old: the publishers add the day's close hours
        // after the close (FRED's NDX the next morning), and the default copy lives 6 hours.
        const behind = !!closedDay && (snap.daily?.date ?? '') < closedDay;
        const h = await o.cboe.dailyHistory(
          listing.providerId,
          now,
          behind ? DAILY_REFRESH_MS : undefined,
        );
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
    snaps.set(listing.symbol, snap);
  }
  const officialMissing = [...snaps].some(
    ([s, snap]) => !!INDEX_ESTIMATE_PROXIES[s] && (snap.daily?.date ?? '') < today,
  );
  const estimatesDue = !!o.etfs && (inSession || (afterHours && officialMissing));
  if (estimatesDue && o.etfs)
    await estimatePass(o.etfs, snaps, state, now, today, dailyDue, errors);
  if (preMarket && o.etfs) await preMarketPass(o.etfs, snaps, now, closedDay, errors);
  for (const [symbol, snap] of snaps) await saveIndexSnapshot(o.db, symbol, snap, now);
  if (dailyDue) state.dailyAt = t;
  await setScanState(o.db, 'index_quotes', {
    status: errors.length ? 'failed' : 'done',
    lastRunAt: now,
    ...(errors.length ? {} : { lastOkAt: now }),
    lastError: errors.length ? errors.join('; ').slice(0, 500) : null,
    note: o.etfs ? null : 'Live estimates off (INDEX_ESTIMATES=off or no app Alpaca key)',
  });
  if (errors.length) o.logger.warn({ errors }, 'index strip pass had failures');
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
      snap.estimate = {
        ...estimateFrom(base, price, now),
        etfTrade:
          read?.trade && read.trade.price > 0
            ? { price: read.trade.price, at: new Date(read.trade.time).toISOString() }
            : null,
        etfDayClose: read?.dayClose ?? null,
      };
      snap.estimateError = null;
    }
  } catch (e) {
    const msg = shortError(e);
    for (const [s] of pairs) (snaps.get(s) as IndexSnapshot).estimateError = msg;
    errors.push(`estimates: ${msg}`);
  }
}

/**
 * Before the open (N942, Yong 2026-12-29): SPY's and QQQ's latest pre-market trade, kept
 * on the index's row apart from its estimate (the official index is not calculated before
 * the open, and the evening's after-hours estimate still stands in until its close
 * arrives). The change is from the last regular close: Alpaca's daily bar when it is that
 * session's, else the one the evening's estimate stored.
 */
async function preMarketPass(
  etfs: EtfPrices,
  snaps: Map<string, IndexSnapshot>,
  now: Date,
  closedDay: string | undefined,
  errors: string[],
): Promise<void> {
  const pairs = [...snaps.keys()]
    .filter((s) => INDEX_ESTIMATE_PROXIES[s])
    .map((s) => [s, INDEX_ESTIMATE_PROXIES[s] as string] as const);
  if (pairs.length === 0) return;
  try {
    const prices = await etfs.latest(pairs.map(([, e]) => e));
    for (const [s, etf] of pairs) {
      const snap = snaps.get(s) as IndexSnapshot;
      const read = prices.get(etf);
      const price = read ? etfPrice(read.trade, read.quote) : null;
      if (!price) continue;
      const closes = [read?.dayClose, snap.estimate?.etfDayClose];
      const close = closes.find((c) => !!c && c.date === closedDay && c.close > 0);
      snap.preMarket = {
        etf,
        price: read?.trade && read.trade.price > 0 ? read.trade.price : price.price,
        at: new Date(
          read?.trade && read.trade.price > 0 ? read.trade.time : price.time,
        ).toISOString(),
        prevClose: close ? close.close : null,
        fetchedAt: now.toISOString(),
      };
    }
  } catch (e) {
    errors.push(`pre-market: ${shortError(e)}`);
  }
}

export interface IndexLoop {
  stop(): Promise<void>;
}

export function startIndexLoop(o: IndexJobOptions & { pollMs?: number }): IndexLoop {
  // Every 5 seconds with live estimates, else once a minute.
  const pollMs = o.pollMs ?? (o.etfs ? INDEX_ESTIMATE_POLL_MS : 60_000);
  const state = newIndexJobState();
  let running = true;
  let wake: (() => void) | undefined;
  const done = (async () => {
    while (running) {
      try {
        await setupRuns.time('railway.index-strip', () => runIndexPass(o, state));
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
