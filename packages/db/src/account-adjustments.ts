import { and, desc, eq, lte, sum } from 'drizzle-orm';
import Decimal from 'decimal.js';
import type { Transaction } from './client';
import { accountAdjustments, tradingAccounts } from './schema';

/**
 * Starting-figure corrections (O-013, N542, ADR 0149). When money moved at the
 * broker outside the app's ledger (holdings the account had before the app's
 * first valuation, trades placed outside the app), the app's equity and the
 * broker's part by that amount for good. A correction records it, dated and
 * labelled, and counts from its date on: the starting figure of every
 * valuation from then is the account's starting equity plus the corrections
 * in force. Each one is listed on the account; none is ever made silently.
 */

export interface AccountAdjustment {
  id: string;
  effectiveDate: string;
  amount: string;
  label: string;
  recordedAt: string;
}

/** The sum of an account's corrections in force on a session. */
export async function adjustmentsThrough(
  tx: Transaction,
  accountId: string,
  sessionDate: string,
): Promise<Decimal> {
  const [row] = await tx
    .select({ total: sum(accountAdjustments.amount) })
    .from(accountAdjustments)
    .where(
      and(
        eq(accountAdjustments.accountId, accountId),
        lte(accountAdjustments.effectiveDate, sessionDate),
      ),
    );
  return new Decimal(row?.total ?? 0);
}

export async function listAccountAdjustments(
  tx: Transaction,
  accountId: string,
): Promise<AccountAdjustment[]> {
  const rows = await tx
    .select()
    .from(accountAdjustments)
    .where(eq(accountAdjustments.accountId, accountId))
    .orderBy(desc(accountAdjustments.effectiveDate), desc(accountAdjustments.recordedAt));
  return rows.map((r) => ({
    id: r.id,
    effectiveDate: r.effectiveDate,
    amount: new Decimal(r.amount).toFixed(2),
    label: r.label,
    recordedAt: r.recordedAt.toISOString(),
  }));
}

export class AdjustmentRefusedError extends Error {}

/**
 * Records a correction on one of the person's own accounts. The amount is
 * signed (negative takes money off), never zero, and at most $100,000 either
 * way; the label says where the money went.
 */
export async function recordAccountAdjustment(
  tx: Transaction,
  input: {
    userId: string;
    accountId: string;
    effectiveDate: string;
    amount: string;
    label: string;
  },
): Promise<AccountAdjustment> {
  const amount = new Decimal(input.amount);
  if (amount.isZero() || amount.abs().gt(100_000) || amount.decimalPlaces() > 2) {
    throw new AdjustmentRefusedError('The amount must be a non-zero dollar figure up to $100,000.');
  }
  const label = input.label.trim();
  if (label.length < 3 || label.length > 300) {
    throw new AdjustmentRefusedError('Say in a few words where the money went (3–300 characters).');
  }
  const [account] = await tx
    .select({ id: tradingAccounts.id })
    .from(tradingAccounts)
    .where(eq(tradingAccounts.id, input.accountId));
  if (!account) throw new AdjustmentRefusedError('No such account.');
  const [row] = await tx
    .insert(accountAdjustments)
    .values({
      userId: input.userId,
      accountId: input.accountId,
      effectiveDate: input.effectiveDate,
      amount: amount.toFixed(2),
      label,
    })
    .returning();
  if (!row) throw new Error('adjustment insert failed');
  return {
    id: row.id,
    effectiveDate: row.effectiveDate,
    amount: new Decimal(row.amount).toFixed(2),
    label: row.label,
    recordedAt: row.recordedAt.toISOString(),
  };
}
