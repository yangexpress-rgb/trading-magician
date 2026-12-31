import { and, asc, eq, inArray, isNotNull, lt, ne, sql } from 'drizzle-orm';
import { recordAudit } from './audit';
import type { Transaction } from './client';
import { brokerOrders, brokerSends, orderIntents, tradingAccounts } from './schema';

/**
 * Send records (N959, ADR 0242) for brokers that keep no client order id
 * (TradeStation). The adapter writes one in its own committed transaction
 * before an order leaves, and links the broker's order id after. A record
 * still `sending` later means the answer was lost: the order may or may not
 * be at the broker, so it is matched or held, never sent again.
 */

export type BrokerSendState = 'sending' | 'sent' | 'refused' | 'not_sent';

export interface BrokerSend {
  id: string;
  accountId: string;
  clientOrderId: string;
  brokerOrderId: string | null;
  state: BrokerSendState;
  symbol: string;
  side: string;
  quantity: string;
  message: string | null;
  createdAt: Date;
  sentAt: Date | null;
}

const columns = {
  id: brokerSends.id,
  accountId: brokerSends.accountId,
  clientOrderId: brokerSends.clientOrderId,
  brokerOrderId: brokerSends.brokerOrderId,
  state: brokerSends.state,
  symbol: brokerSends.symbol,
  side: brokerSends.side,
  quantity: brokerSends.quantity,
  message: brokerSends.message,
  createdAt: brokerSends.createdAt,
  sentAt: brokerSends.sentAt,
};

/**
 * Starts a send, or returns the one already recorded for this client order
 * id (`fresh: false`). A `not_sent` record (it never left the app) starts
 * again as `sending`.
 */
export async function beginSend(
  tx: Transaction,
  input: {
    userId: string;
    accountId: string;
    clientOrderId: string;
    symbol: string;
    side: string;
    quantity: string;
  },
): Promise<{ send: BrokerSend; fresh: boolean }> {
  const [inserted] = await tx
    .insert(brokerSends)
    .values(input)
    .onConflictDoNothing({ target: [brokerSends.accountId, brokerSends.clientOrderId] })
    .returning(columns);
  if (inserted) return { send: inserted as BrokerSend, fresh: true };
  const [existing] = await tx
    .select(columns)
    .from(brokerSends)
    .where(
      and(
        eq(brokerSends.accountId, input.accountId),
        eq(brokerSends.clientOrderId, input.clientOrderId),
      ),
    )
    .for('update');
  if (!existing) throw new Error('send record vanished');
  if (existing.state === 'not_sent') {
    const [again] = await tx
      .update(brokerSends)
      .set({ state: 'sending', message: null })
      .where(eq(brokerSends.id, existing.id))
      .returning(columns);
    return { send: again as BrokerSend, fresh: true };
  }
  return { send: existing as BrokerSend, fresh: false };
}

export async function markSendSent(
  tx: Transaction,
  id: string,
  brokerOrderId: string,
  now: Date,
): Promise<void> {
  await tx
    .update(brokerSends)
    .set({ state: 'sent', brokerOrderId, sentAt: now, message: null })
    .where(eq(brokerSends.id, id));
}

export async function markSendRefused(tx: Transaction, id: string, message: string): Promise<void> {
  await tx
    .update(brokerSends)
    .set({ state: 'refused', message: message.slice(0, 500) })
    .where(eq(brokerSends.id, id));
}

/** The order never left the app (no sign-in, the request budget was full, a 429): it may go again. */
export async function markSendNotSent(tx: Transaction, id: string, message: string): Promise<void> {
  await tx
    .update(brokerSends)
    .set({ state: 'not_sent', message: message.slice(0, 500) })
    .where(and(eq(brokerSends.id, id), eq(brokerSends.state, 'sending')));
}

/** The client order id behind each linked broker order id, for one account. */
export async function linkedSends(
  tx: Transaction,
  accountId: string,
  brokerOrderIds?: readonly string[],
): Promise<Map<string, string>> {
  const rows = await tx
    .select({ brokerOrderId: brokerSends.brokerOrderId, clientOrderId: brokerSends.clientOrderId })
    .from(brokerSends)
    .where(
      and(
        eq(brokerSends.accountId, accountId),
        isNotNull(brokerSends.brokerOrderId),
        ...(brokerOrderIds ? [inArray(brokerSends.brokerOrderId, [...brokerOrderIds, ''])] : []),
      ),
    );
  const linked = new Map<string, string>();
  for (const r of rows) if (r.brokerOrderId) linked.set(r.brokerOrderId, r.clientOrderId);
  return linked;
}

/**
 * What the app has already recorded as filled on a broker order: the base
 * that the broker's running totals are turned into new fills from.
 */
export async function recordedFill(
  tx: Transaction,
  accountId: string,
  brokerOrderId: string,
): Promise<{ quantity: string; averagePrice: string | null } | undefined> {
  const [row] = await tx
    .select({ quantity: brokerOrders.filledQuantity, averagePrice: brokerOrders.averagePrice })
    .from(brokerOrders)
    .innerJoin(orderIntents, eq(orderIntents.id, brokerOrders.intentId))
    .where(
      and(eq(brokerOrders.brokerOrderId, brokerOrderId), eq(orderIntents.accountId, accountId)),
    )
    .limit(1);
  return row;
}

export class HeldSendError extends Error {
  override name = 'HeldSendError';
}

/** Sends still unanswered on the owner's accounts: what the owner is asked to settle. */
export async function heldSends(
  tx: Transaction,
  olderThan: Date,
): Promise<(BrokerSend & { accountNickname: string })[]> {
  const rows = await tx
    .select({ ...columns, accountNickname: tradingAccounts.nickname })
    .from(brokerSends)
    .innerJoin(tradingAccounts, eq(tradingAccounts.id, brokerSends.accountId))
    .where(and(eq(brokerSends.state, 'sending'), lt(brokerSends.createdAt, olderThan)))
    .orderBy(asc(brokerSends.createdAt));
  return rows as (BrokerSend & { accountNickname: string })[];
}

/**
 * N960 (ADR 0243): the owner settles a held send after looking at
 * TradeStation. `not_placed` lets it go again on the next pass; `placed`
 * links the order TradeStation shows, and its fills follow from there.
 */
export async function releaseHeldSend(
  tx: Transaction,
  input: {
    userId: string;
    sendId: string;
    outcome: 'placed' | 'not_placed';
    brokerOrderId?: string | undefined;
    now: Date;
  },
): Promise<void> {
  const [send] = await tx
    .select(columns)
    .from(brokerSends)
    .where(eq(brokerSends.id, input.sendId))
    .for('update');
  if (!send) throw new HeldSendError('That order was not found');
  if (send.state !== 'sending') throw new HeldSendError('That order is already settled');
  if (input.outcome === 'placed') {
    const id = input.brokerOrderId?.trim() ?? '';
    if (!/^[A-Za-z0-9-]{1,40}$/.test(id)) {
      throw new HeldSendError('Give the order number TradeStation shows for it');
    }
    const [taken] = await tx
      .select({ id: brokerSends.id })
      .from(brokerSends)
      .where(and(eq(brokerSends.accountId, send.accountId), eq(brokerSends.brokerOrderId, id)));
    if (taken) throw new HeldSendError('That TradeStation order is already linked to another');
    await markSendSent(tx, send.id, id, input.now);
  } else {
    await tx
      .update(brokerSends)
      .set({ state: 'not_sent', message: 'The owner said it was not placed' })
      .where(eq(brokerSends.id, send.id));
  }
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: 'broker_send.released',
    resourceType: 'trading_account',
    resourceId: send.accountId,
    context: {
      clientOrderId: send.clientOrderId,
      outcome: input.outcome,
      ...(input.outcome === 'placed' ? { brokerOrderId: input.brokerOrderId?.trim() } : {}),
    },
  });
}

/**
 * N961 (ADR 0244): how many orders left for the account in the last ten
 * minutes and on this New York day, for the runaway breaker. A request that
 * never left (`not_sent`) does not count.
 */
export async function sendCounts(
  tx: Transaction,
  accountId: string,
  now: Date,
): Promise<{ tenMinutes: number; day: number }> {
  const since = new Date(now.getTime() - 10 * 60_000).toISOString();
  const at = now.toISOString();
  const [row] = await tx
    .select({
      tenMinutes: sql<number>`count(*) filter (where ${brokerSends.createdAt} >= ${since}::timestamptz)::int`,
      day: sql<number>`count(*) filter (where (${brokerSends.createdAt} at time zone 'America/New_York')::date = (${at}::timestamptz at time zone 'America/New_York')::date)::int`,
    })
    .from(brokerSends)
    .where(and(eq(brokerSends.accountId, accountId), ne(brokerSends.state, 'not_sent')));
  return { tenMinutes: row?.tenMinutes ?? 0, day: row?.day ?? 0 };
}
