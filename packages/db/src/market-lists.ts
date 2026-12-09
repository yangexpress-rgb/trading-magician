import { asc } from 'drizzle-orm';
import type { Database, Transaction } from './client';
import { marketLists } from './schema';

/** Alpaca's screener lists (N661, ADR 0181): one row per list, replaced in place. */

type Db = Database | Transaction;

export interface StoredMarketList {
  kind: string;
  rows: {
    symbol: string;
    price?: number;
    change?: number;
    percentChange?: number;
    volume?: number;
    trades?: number;
  }[];
  asOf: Date | null;
  updatedAt: Date;
}

export async function saveMarketList(
  db: Db,
  list: { kind: string; rows: StoredMarketList['rows']; asOf: Date | null },
  at: Date,
): Promise<void> {
  await db
    .insert(marketLists)
    .values({ kind: list.kind, rows: list.rows, asOf: list.asOf, updatedAt: at })
    .onConflictDoUpdate({
      target: marketLists.kind,
      set: { rows: list.rows, asOf: list.asOf, updatedAt: at },
    });
}

export async function loadMarketLists(db: Db): Promise<StoredMarketList[]> {
  const rows = await db.select().from(marketLists).orderBy(asc(marketLists.kind));
  return rows.map((r) => ({ ...r, rows: r.rows as StoredMarketList['rows'] }));
}
