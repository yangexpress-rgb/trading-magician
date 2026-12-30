import { addDays, EARLIER_SHARE_TEXT, isIndicatorOnlyClass, type BarRequest } from '@tm/domain';
import type { Sql } from './db';
import { holderIndex, tickerOwners, type TickerOwners } from './owners';

/**
 * Bars from before a ticker's present share (N902). When a share is replaced under the same ticker
 * (a merger, a reverse split, another company), Alpaca answers a request that reaches the new
 * share's first day with the new share alone, and one that ends before it with the earlier share.
 * The store asks for daily bars in one long range and for minutes month by month, so it holds
 * minutes of the earlier share and no daily bars of it.
 *
 * A back test reads what Railway's request would get: from the first daily bar on when the window
 * reaches it, and nothing from the store when it does not (`earlierShareLacks`).
 */

/** Each holder's first daily bar, its ticker's former owners included; absent when it has none. */
export async function firstDailyDays(
  sql: Sql,
  owners: TickerOwners,
  holders: readonly number[],
): Promise<Map<number, string>> {
  const holderOf = holderIndex(owners, holders);
  const out = new Map<number, string>();
  if (holderOf.size === 0) return out;
  const rows = await sql<{ id: string; first: string | null }[]>`
    SELECT i.id, (SELECT min(day)::text FROM store.bar_1d_raw r WHERE r.instrument_id = i.id) AS first
      FROM unnest(${sql.array([...holderOf.keys()])}::bigint[]) AS i(id)`;
  for (const r of rows) {
    const holder = holderOf.get(Number(r.id));
    if (holder === undefined || r.first === null) continue;
    const known = out.get(holder);
    if (known === undefined || r.first < known) out.set(holder, r.first);
  }
  return out;
}

/** The first moment of a New York day that any bar of it can have. */
export const dayStart = (day: string) => Date.parse(`${day}T04:00:00Z`);

/**
 * Why the store cannot serve these requests, when one ends before its stock's first daily bar and
 * the store's minutes show an earlier share under the ticker; null when it can. A stock that was
 * simply not listed yet has no such minutes: neither runner has bars for it.
 */
export async function earlierShareLacks(
  sql: Sql,
  requests: readonly BarRequest[],
): Promise<string | null> {
  const found = (await earlierShares(sql, requests)).map(
    (e) => `${e.symbol} (its present share trades since ${e.first})`,
  );
  if (found.length === 0) return null;
  const shown = found.sort().slice(0, 5).join(', ');
  const more = found.length > 5 ? ` and ${found.length - 5} more` : '';
  return `The Mac Studio's market store lacks daily bars for ${shown}${more}: ${EARLIER_SHARE_TEXT}`;
}

/**
 * N949: the tickers these requests would read only an earlier share of, with the present share's
 * first day; a back test leaves them out and names them instead of going to Railway (the owner).
 */
export async function earlierShares(
  sql: Sql,
  requests: readonly BarRequest[],
): Promise<{ symbol: string; first: string }[]> {
  const ends = new Map<string, string>();
  for (const r of requests) {
    if (isIndicatorOnlyClass(r.assetClass)) continue;
    // The app's Alpaca code asks to the start of the second day after the last one.
    const end = addDays(r.to, 1);
    if (end < (ends.get(r.symbol) ?? '9999-12-31')) ends.set(r.symbol, end);
  }
  if (ends.size === 0) return [];
  const rows = await sql<{ id: string; symbol: string }[]>`
    SELECT instrument_id AS id, symbol FROM store.instrument
     WHERE symbol IN ${sql([...ends.keys()])} AND ticker_of IS NULL`;
  const ids = rows.map((r) => Number(r.id));
  const owners = await tickerOwners(sql, ids);
  const firsts = await firstDailyDays(sql, owners, ids);
  const found: { symbol: string; first: string }[] = [];
  for (const r of rows) {
    const first = firsts.get(Number(r.id));
    if (first === undefined || first <= (ends.get(r.symbol) as string)) continue;
    const [m] = await sql<{ earlier: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM store.bar_1m_raw
                      WHERE instrument_id = ${r.id} AND ts < ${new Date(dayStart(first))}) AS earlier`;
    if (m?.earlier) found.push({ symbol: r.symbol, first });
  }
  return found;
}
