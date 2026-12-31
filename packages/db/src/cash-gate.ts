import { signsInWithOAuth } from '@tm/domain';
import Decimal from 'decimal.js';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import type { Transaction } from './client';
import { brokerConnections, brokerOrders, orderIntents, tradingAccounts } from './schema';

/**
 * N960 (ADR 0243, v5 design): on a TradeStation account a buy spends cash
 * only, never buying power, so the account never borrows. What can be spent
 * is CashBalance, less uncleared deposits, less what the app's own buys still
 * working there will cost. At or below zero nothing is spent.
 */

export async function spendsCashOnly(tx: Transaction, accountId: string): Promise<boolean> {
  const [row] = await tx
    .select({ provider: brokerConnections.provider })
    .from(tradingAccounts)
    .innerJoin(brokerConnections, eq(brokerConnections.id, tradingAccounts.brokerConnectionId))
    .where(eq(tradingAccounts.id, accountId));
  return row ? signsInWithOAuth(row.provider) : false;
}

/** The unfilled value of the app's buys still working on the account, this one left out. */
export async function workingBuyValue(
  tx: Transaction,
  accountId: string,
  exceptIntentId: string,
): Promise<Decimal> {
  const rows = await tx
    .select({
      value: sql<string>`coalesce(sum((${orderIntents.quantity} - ${brokerOrders.filledQuantity})
        * coalesce(${orderIntents.limitPrice}, ${orderIntents.referencePrice})), 0)`,
    })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .where(
      and(
        eq(orderIntents.accountId, accountId),
        eq(orderIntents.side, 'buy'),
        ne(orderIntents.id, exceptIntentId),
        inArray(brokerOrders.state, ['submitted', 'acknowledged', 'partially_filled']),
      ),
    );
  return new Decimal(rows[0]?.value ?? 0);
}

export function spendableCash(input: {
  cash: Decimal;
  uncleared: Decimal;
  workingBuys: Decimal;
}): Decimal {
  return input.cash.minus(input.uncleared).minus(input.workingBuys);
}

/** What one buy costs at its limit, or at its reference price for a market order. */
export async function buyCost(tx: Transaction, intentId: string): Promise<Decimal | undefined> {
  const [row] = await tx
    .select({
      quantity: orderIntents.quantity,
      limitPrice: orderIntents.limitPrice,
      referencePrice: orderIntents.referencePrice,
    })
    .from(orderIntents)
    .where(eq(orderIntents.id, intentId));
  if (!row) return undefined;
  return new Decimal(row.quantity).mul(row.limitPrice ?? row.referencePrice);
}

/** N961: the price an order's decision saw and its phase, for the live checks. */
export async function intentForLiveCheck(
  tx: Transaction,
  intentId: string,
): Promise<{ referencePrice: string | undefined; phase: string | undefined }> {
  const [row] = await tx
    .select({ referencePrice: orderIntents.referencePrice, phase: orderIntents.phase })
    .from(orderIntents)
    .where(eq(orderIntents.id, intentId));
  return { referencePrice: row?.referencePrice ?? undefined, phase: row?.phase ?? undefined };
}
