import { saveIndexSnapshot, setScanState, loadIndexSnapshots, type Database } from '@tm/db';
import {
  CBOE_QUOTE_HEADERS,
  CBOE_QUOTE_URL,
  dailyFigures,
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
 * The indices strip's poll (ADR 0146, N518), one small loop in the worker,
 * shared by everyone (not per person, as FNG):
 * - Cboe's delayed quotes for SPX, NDX and the VIX once a minute from the
 *   open to 15 minutes after the close on NYSE trading days, then one read
 *   20 minutes after the close for the official close; about 1,200 requests
 *   a trading day, none outside it. Browser-like headers (Yong's decision,
 *   2026-12-02); `quotes: false` (INDEX_QUOTES=off) sends none.
 * - Each index's daily figures (last close, 52-week range) from the same
 *   history its daily bars come from, refreshed every 30 minutes.
 * A failure keeps the last stored figures, records the error, and sets the
 * job's health; nothing else in the worker waits on it.
 */

export interface IndexJobOptions {
  db: Database;
  cboe: Pick<CboeProvider, 'dailyHistory'>;
  /** False: the kill switch, no quote requests at all. */
  quotes: boolean;
  fetch?: Fetch | undefined;
  quoteUrl?: string | undefined;
  logger: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
  now?: () => Date;
  timeoutMs?: number;
}

export interface IndexJobState {
  /** The New York day the after-close read was made. */
  finalOn: string;
  dailyAt: number;
}

export const newIndexJobState = (): IndexJobState => ({ finalOn: '', dailyAt: 0 });

const DAILY_REFRESH_MS = 30 * 60_000;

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
  const due = o.quotes ? indexQuotesDue(now, state.finalOn === today) : null;
  const dailyDue = now.getTime() - state.dailyAt >= DAILY_REFRESH_MS;
  if (!due && !dailyDue) return 0;

  const stored = new Map((await loadIndexSnapshots(o.db)).map((r) => [r.symbol, r.snapshot]));
  let read = 0;
  const errors: string[] = [];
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
    await saveIndexSnapshot(o.db, listing.symbol, snap, now);
  }
  if (dailyDue) state.dailyAt = now.getTime();
  if (due === 'final') state.finalOn = today;
  await setScanState(o.db, 'index_quotes', {
    status: errors.length ? 'failed' : 'done',
    lastRunAt: now,
    ...(errors.length ? {} : { lastOkAt: now }),
    lastError: errors.length ? errors.join('; ').slice(0, 500) : null,
    note: o.quotes ? null : 'Quotes switched off (INDEX_QUOTES=off): daily figures only',
  });
  if (errors.length) o.logger.warn({ errors }, 'index strip pass had failures');
  else if (due === 'final') o.logger.info({ read }, 'index strip final read done');
  return read;
}

export interface IndexLoop {
  stop(): Promise<void>;
}

export function startIndexLoop(o: IndexJobOptions & { pollMs?: number }): IndexLoop {
  const pollMs = o.pollMs ?? 60_000;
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
