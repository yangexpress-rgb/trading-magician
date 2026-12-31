import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import type { Transaction } from './client';
import { brokerOrders, brokerSends, orderIntents } from './schema';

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
