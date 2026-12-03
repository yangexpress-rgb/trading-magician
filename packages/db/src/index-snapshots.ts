import type { IndexSnapshot } from '@tm/domain';
import { asc } from 'drizzle-orm';
import type { Database, Transaction } from './client';
import { indexSnapshots } from './schema';

/** The indices strip's stored figures (ADR 0146): one row per index, replaced in place. */

type Db = Database | Transaction;

export async function saveIndexSnapshot(
  db: Db,
  symbol: string,
  snapshot: IndexSnapshot,
  at: Date,
): Promise<void> {
  await db
    .insert(indexSnapshots)
    .values({ symbol, snapshot, updatedAt: at })
    .onConflictDoUpdate({ target: indexSnapshots.symbol, set: { snapshot, updatedAt: at } });
}

export async function loadIndexSnapshots(
  db: Db,
): Promise<{ symbol: string; snapshot: IndexSnapshot; updatedAt: Date }[]> {
  const rows = await db.select().from(indexSnapshots).orderBy(asc(indexSnapshots.symbol));
  return rows.map((r) => ({ ...r, snapshot: r.snapshot as IndexSnapshot }));
}
