import {
  AlpacaClient,
  fetchMostActives,
  fetchMovers,
  type AlpacaClientOptions,
  type Fetch,
  type MarketList,
} from '@tm/alpaca';
import { saveMarketList, setScanState, type Database } from '@tm/db';
import { regularSession, nyDate } from '@tm/domain';
import { setupRuns } from '../setup-runs';

/**
 * Alpaca's screener lists (N665, ADR 0181), shared by everyone: the most
 * active stocks by volume and by trades and the top gainers and losers, read
 * once a minute with the app's Alpaca key from the open to 15 minutes after
 * the close on NYSE trading days (3 requests a minute; none outside it). A
 * failure keeps the last stored lists and records the error.
 */

export interface MarketListJobOptions {
  db: Database;
  /** The app key, or a function giving the current one (N826). */
  credentials: AlpacaClientOptions['credentials'];
  fetch?: Fetch | undefined;
  /** Tests and E2E only: a local fake in place of Alpaca's hosts. */
  fake?: { tradingUrl: string; dataUrl: string } | undefined;
  logger: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
  now?: () => Date;
}

const AFTER_CLOSE_MS = 15 * 60_000;
/** How many rows each list keeps. */
export const MARKET_LIST_TOP = 50;

/** The lists are read from the open to 15 minutes after the close of an NYSE session. */
export function marketListsDue(now: Date): boolean {
  const session = regularSession(nyDate(now));
  if (!session) return false;
  const t = now.getTime();
  return t >= Date.parse(session.open) && t <= Date.parse(session.close) + AFTER_CLOSE_MS;
}

const shortError = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 200);

/** One pass; returns the lists stored. */
export async function runMarketListPass(o: MarketListJobOptions): Promise<number> {
  const now = (o.now ?? (() => new Date()))();
  if (!marketListsDue(now)) return 0;
  const client = new AlpacaClient({
    credentials: o.credentials,
    fetch: o.fetch,
    background: true,
    ...(o.fake ? { tradingUrl: o.fake.tradingUrl, dataUrl: o.fake.dataUrl, allowLocal: true } : {}),
  });
  const errors: string[] = [];
  const lists: MarketList[] = [];
  const reads: [string, () => Promise<MarketList | MarketList[]>][] = [
    ['most active by volume', () => fetchMostActives(client, 'volume', MARKET_LIST_TOP)],
    ['most active by trades', () => fetchMostActives(client, 'trades', MARKET_LIST_TOP)],
    ['movers', () => fetchMovers(client, MARKET_LIST_TOP)],
  ];
  for (const [name, read] of reads) {
    try {
      const got = await read();
      lists.push(...(Array.isArray(got) ? got : [got]));
    } catch (e) {
      errors.push(`${name}: ${shortError(e)}`);
    }
  }
  for (const list of lists) {
    await saveMarketList(
      o.db,
      {
        kind: list.kind,
        rows: list.rows,
        asOf: list.lastUpdated ? new Date(list.lastUpdated) : null,
      },
      now,
    );
  }
  await setScanState(o.db, 'market_lists', {
    status: errors.length ? 'failed' : 'done',
    lastRunAt: now,
    ...(errors.length ? {} : { lastOkAt: now }),
    lastError: errors.length ? errors.join('; ').slice(0, 500) : null,
    note: null,
  });
  if (errors.length) o.logger.warn({ errors }, 'market lists pass had failures');
  return lists.length;
}

export interface MarketListLoop {
  stop(): Promise<void>;
}

export function startMarketListLoop(o: MarketListJobOptions & { pollMs?: number }): MarketListLoop {
  const pollMs = o.pollMs ?? 60_000;
  let running = true;
  let wake: (() => void) | undefined;
  const done = (async () => {
    while (running) {
      try {
        await setupRuns.time('railway.market-lists', () => runMarketListPass(o));
      } catch (e) {
        o.logger.warn({ err: shortError(e) }, 'market lists pass failed');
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
