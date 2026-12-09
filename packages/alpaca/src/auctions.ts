import type { AlpacaClient } from './client';

/**
 * Official opening auction prices (N663, ADR 0182) from Alpaca's SIP auctions
 * endpoint, for back tests' at-the-open fills. A day's `o` list holds the
 * opening prints of several exchanges (e.g. XOM on 2024-05-16: NYSE 118.89 for
 * 181,275 shares, Arca 118.95 for 2, Nasdaq 118.54 for 124). Alpaca's daily
 * bar opens at the first valid trade, which can be a small print on another
 * exchange; the official open is the listing exchange's auction. Its print is
 * by far the largest, so the largest opening print (condition O "opening
 * print" or Q "market center official open") is taken, Q first on a tie.
 * Prices are as traded: not adjusted for splits or dividends.
 */

export interface AuctionPrint {
  /** Condition. */
  c?: string;
  p?: number;
  s?: number;
  t?: string;
  x?: string;
}

interface AuctionDay {
  d?: string;
  o?: AuctionPrint[] | null;
  c?: AuctionPrint[] | null;
}

interface AuctionsPage {
  auctions?: Record<string, AuctionDay[] | null> | null;
  next_page_token?: string | null;
}

const OPEN_CONDITIONS = new Set(['O', 'Q']);

/** The official open among one day's opening prints, or undefined. */
export function officialOpen(prints: readonly AuctionPrint[]): number | undefined {
  let best: AuctionPrint | undefined;
  for (const p of prints) {
    if (!p.c || !OPEN_CONDITIONS.has(p.c)) continue;
    if (typeof p.p !== 'number' || !(p.p > 0) || typeof p.s !== 'number') continue;
    if (!best || p.s > (best.s as number) || (p.s === best.s && p.c === 'Q' && best.c !== 'Q'))
      best = p;
  }
  return best?.p;
}

/** Symbols in one auctions request. */
export const AUCTION_BATCH = 100;
const MAX_PAGES = 500;

/**
 * Each symbol's official opening auction price by New York date
 * (YYYY-MM-DD), from `from` to `to` inclusive, every page.
 */
export async function fetchOpeningAuctions(
  client: Pick<AlpacaClient, 'data'>,
  symbols: readonly string[],
  from: string,
  to: string,
  call: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn(),
): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>();
  const wanted = [...new Set(symbols)];
  for (let at = 0; at < wanted.length; at += AUCTION_BATCH) {
    const batch = wanted.slice(at, at + AUCTION_BATCH);
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const token = pageToken;
      const r = await call(() =>
        client.data<AuctionsPage>('/v2/stocks/auctions', {
          symbols: batch.join(','),
          start: from,
          end: to,
          feed: 'sip',
          limit: 10_000,
          sort: 'asc',
          page_token: token,
        }),
      );
      for (const [symbol, days] of Object.entries(r.auctions ?? {})) {
        for (const day of days ?? []) {
          if (!day.d || !day.o) continue;
          const price = officialOpen(day.o);
          if (price === undefined) continue;
          const byDate = out.get(symbol) ?? new Map<string, number>();
          byDate.set(day.d.slice(0, 10), price);
          out.set(symbol, byDate);
        }
      }
      if (!r.next_page_token) break;
      pageToken = r.next_page_token;
    }
  }
  return out;
}
