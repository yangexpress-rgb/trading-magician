import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import type { Transaction } from './client';
import { accountValuations, fills, instruments, orderIntents } from './schema';

/**
 * Reads behind the connector's live tools (spec Dec 18 P1-1): the same rows the
 * Execution pages show, shaped for an agent. Nothing here writes.
 */

export interface FillRow {
  id: string;
  intentId: string;
  runtimeId: string;
  cycleId: string;
  phase: string;
  legLabel: string;
  symbol: string;
  side: string;
  /** `trade`, or `expiry`, `assignment` or `exercise` for an options lifecycle fill. */
  kind: string;
  quantity: string;
  price: string;
  fee: string;
  accountId: string;
  filledAt: string;
}

/** A strategy's fills, newest first: every run of it, optionally since an instant. */
export async function listStrategyFills(
  tx: Transaction,
  strategyId: string,
  options: { since?: string | undefined; limit?: number | undefined } = {},
): Promise<FillRow[]> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const rows = await tx
    .select({
      id: fills.id,
      intentId: fills.intentId,
      runtimeId: orderIntents.runtimeId,
      cycleId: orderIntents.cycleId,
      phase: orderIntents.phase,
      legLabel: orderIntents.legLabel,
      symbol: instruments.symbol,
      side: orderIntents.side,
      kind: fills.kind,
      quantity: fills.quantity,
      price: fills.price,
      fee: fills.fee,
      accountId: orderIntents.accountId,
      filledAt: fills.filledAt,
    })
    .from(fills)
    .innerJoin(
      orderIntents,
      and(eq(orderIntents.id, fills.intentId), eq(orderIntents.userId, fills.userId)),
    )
    .innerJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .where(
      and(
        eq(orderIntents.strategyId, strategyId),
        options.since ? gte(fills.filledAt, new Date(options.since)) : undefined,
      ),
    )
    .orderBy(desc(fills.filledAt), desc(fills.id))
    .limit(limit);
  return rows.map((r) => ({ ...r, filledAt: r.filledAt.toISOString() }));
}

export interface ReconciliationRow {
  accountId: string;
  sessionDate: string;
  asOf: string;
  /** `final` once valued from the broker's official close; `provisional` before; null mid-session. */
  closeStatus: string | null;
  closeSource: string | null;
  appEquity: string | null;
  brokerEquity: string | null;
  /** Broker equity less app equity; null when the broker reported none. */
  difference: string | null;
  /** The part of the difference explained by options held at cost (N469). */
  explainedByOptions: string | null;
  appCash: string | null;
  brokerCash: string | null;
  /** Instruments whose quantities differ: the app's and the broker's. */
  positionDifferences: { instrumentId: string; symbol: string; app: string; broker: string }[];
  /** At an official close (N539): the difference split into cash and per-instrument lines. */
  closeLines: unknown[];
  flagged: boolean;
  staleMarks: number;
}

/**
 * An account's close reconciliation (O-013, ADR 0149) for a session date, or
 * its latest on or before it; null if the account has none.
 */
export async function accountReconciliation(
  tx: Transaction,
  accountId: string,
  sessionDate?: string,
): Promise<ReconciliationRow | null> {
  const [r] = await tx
    .select()
    .from(accountValuations)
    .where(
      and(
        eq(accountValuations.accountId, accountId),
        sessionDate ? lte(accountValuations.sessionDate, sessionDate) : sql`true`,
      ),
    )
    .orderBy(desc(accountValuations.sessionDate))
    .limit(1);
  if (!r) return null;
  return {
    accountId: r.accountId,
    sessionDate: r.sessionDate,
    asOf: r.asOf.toISOString(),
    closeStatus: r.closeStatus,
    closeSource: r.closeSource,
    appEquity: r.appEquity,
    brokerEquity: r.brokerEquity,
    difference: r.difference,
    explainedByOptions: r.explainedByOptions,
    appCash: r.appCash,
    brokerCash: r.brokerCash,
    positionDifferences: Array.isArray(r.positionDifferences)
      ? (r.positionDifferences as ReconciliationRow['positionDifferences'])
      : [],
    closeLines: Array.isArray(r.closeLines) ? (r.closeLines as unknown[]) : [],
    flagged: r.flagged,
    staleMarks: r.staleMarks,
  };
}
