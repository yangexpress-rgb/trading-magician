import { sql } from 'drizzle-orm';
import type { Database, Transaction } from './client';
import { corporateActions } from './schema';

/**
 * Corporate actions beyond cash dividends (N662, ADR 0181): stored once for
 * everyone, and the members who hold each symbol are told about it.
 */

type Db = Database | Transaction;

export interface CorporateActionRow {
  id: string;
  kind: string;
  symbol: string;
  otherSymbol: string | null;
  processDate: string | null;
  effectiveDate: string | null;
  oldRate: number | null;
  newRate: number | null;
  cashRate: number | null;
}

const text = (n: number | null) => (n === null ? null : String(n));

/** Stores or refreshes the actions; returns how many were written. */
export async function saveCorporateActions(
  db: Db,
  actions: readonly CorporateActionRow[],
  at: Date,
): Promise<number> {
  if (actions.length === 0) return 0;
  const values = actions.map((a) => ({
    id: a.id,
    kind: a.kind,
    symbol: a.symbol,
    otherSymbol: a.otherSymbol,
    processDate: a.processDate,
    effectiveDate: a.effectiveDate,
    oldRate: text(a.oldRate),
    newRate: text(a.newRate),
    cashRate: text(a.cashRate),
    fetchedAt: at,
  }));
  await db
    .insert(corporateActions)
    .values(values)
    .onConflictDoUpdate({
      target: corporateActions.id,
      set: {
        kind: sql`excluded.kind`,
        symbol: sql`excluded.symbol`,
        otherSymbol: sql`excluded.other_symbol`,
        processDate: sql`excluded.process_date`,
        effectiveDate: sql`excluded.effective_date`,
        oldRate: sql`excluded.old_rate`,
        newRate: sql`excluded.new_rate`,
        cashRate: sql`excluded.cash_rate`,
        fetchedAt: sql`excluded.fetched_at`,
      },
    });
  return values.length;
}

/**
 * Every member's held stock symbols across all their accounts, an option
 * counting as its underlying: the latest position snapshot of each account
 * and instrument, when not zero. Read through a SECURITY DEFINER function
 * only the worker may call, since it crosses tenants.
 */
export async function heldSymbolOwners(db: Db): Promise<{ userId: string; symbol: string }[]> {
  const rows = await db.execute<{ user_id: string; symbol: string }>(
    sql`select user_id, symbol from held_symbol_owners()`,
  );
  return rows.map((r) => ({ userId: r.user_id, symbol: r.symbol }));
}
