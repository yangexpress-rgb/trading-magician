import type { Sql } from './db';

/**
 * Who a ticker belonged to, day by day (N837). A ticker that a second company took over is one
 * instrument per company: the holder (the row that has the ticker now, with the app's id) and a
 * former owner for each company before it (`ticker_of` names the holder, `ticker_until` the last
 * day the ticker counts as its own). Alpaca answers by ticker, so what comes back for a ticker is
 * written to the owner of each day; whoever reads one instrument reads one company.
 */

export interface FormerOwner {
  instrumentId: number;
  /** The last day the ticker counts as this company's (the day before the next one's first bar). */
  until: string;
}

/** The former owners of each holder's ticker, the oldest first. Holders without any are absent. */
export type TickerOwners = ReadonlyMap<number, readonly FormerOwner[]>;

export async function tickerOwners(sql: Sql, holders?: readonly number[]): Promise<TickerOwners> {
  if (holders?.length === 0) return new Map();
  const rows = await sql<{ id: string; holder: string; until: string }[]>`
    SELECT instrument_id AS id, ticker_of AS holder, ticker_until::text AS until
      FROM store.instrument
     WHERE ticker_of IS NOT NULL
       ${holders ? sql`AND ticker_of IN ${sql(holders as number[])}` : sql``}
     ORDER BY ticker_of, ticker_until`;
  const out = new Map<number, FormerOwner[]>();
  for (const r of rows) {
    const holder = Number(r.holder);
    const list = out.get(holder) ?? [];
    list.push({ instrumentId: Number(r.id), until: r.until });
    out.set(holder, list);
  }
  return out;
}

/** The instrument the holder's ticker belonged to on `day`. */
export function ownerOn(owners: TickerOwners, holder: number, day: string): number {
  return owners.get(holder)?.find((f) => day <= f.until)?.instrumentId ?? holder;
}

/** These holders and the former owners of their tickers. */
export function withFormers(owners: TickerOwners, holders: readonly number[]): number[] {
  return holders.flatMap((h) => [...(owners.get(h) ?? []).map((f) => f.instrumentId), h]);
}

/** For each of these holders and their former owners, the holder. */
export function holderIndex(owners: TickerOwners, holders: readonly number[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const h of holders) {
    out.set(h, h);
    for (const f of owners.get(h) ?? []) out.set(f.instrumentId, h);
  }
  return out;
}
