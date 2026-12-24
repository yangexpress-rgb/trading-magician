import { createHash } from 'node:crypto';
import {
  buyingPowerRefusal,
  deriveBrokerOrder,
  idempotencySeed,
  isTerminalOrderState,
  riskRefusalText,
  transitionOrder,
  UNCOUNTED_OPTION_CODES,
  type BrokerUpdate,
  type IdempotencyParts,
  type OrderIntent,
  type OrderState,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { recordAudit } from './audit';
import type { Transaction } from './client';
import { noteBuyingPowerRefusal } from './account-monitor';
import { notify } from './notifications';
import {
  brokerOrders,
  fills,
  instruments,
  orderEvents,
  orderIntents,
  strategies,
  strategyRuntimes,
} from './schema';
import { strategyLabelSql } from './strategy-label';

/**
 * Order intents and their broker-side state (Design v1.0 §8.2–8.5; ADR 0010).
 *
 * An intent is written once and never changed. Its current state lives in
 * `broker_order`, which only this module updates, always while holding that
 * row's lock. Broker updates are stored as they arrive and the state is then
 * derived from all of them, so retries, duplicates and out-of-order delivery
 * converge on the same answer.
 */

export class OrderError extends Error {
  constructor(
    public readonly code: 'not_found' | 'invalid_state' | 'account_mismatch',
    message: string,
  ) {
    super(message);
    this.name = 'OrderError';
  }
}

/**
 * A deterministic, broker-safe client order id (§8.5): 36 characters, so it fits
 * every common broker's client-order-id limit.
 */
export function idempotencyKey(parts: IdempotencyParts): string {
  return `tm1-${createHash('sha256').update(idempotencySeed(parts)).digest('hex').slice(0, 32)}`;
}

export interface RecordedIntent {
  intentId: string;
  /** False when an intent with the same idempotency key already existed. */
  created: boolean;
  state: OrderState;
}

/**
 * Stores an intent whose risk check has just run. An intent that passed is
 * `ready` to submit; one that failed is `rejected` and never reaches a broker.
 * Recording the same idempotency key twice returns the first intent unchanged.
 */
export async function recordOrderIntent(
  tx: Transaction,
  userId: string,
  intent: OrderIntent,
): Promise<RecordedIntent> {
  // A safety close always says why (N306); the database refuses one without.
  if (intent.source === 'system' && !intent.closeReason?.trim()) {
    throw new OrderError('invalid_state', 'A safety close needs its reason');
  }
  // A6 (N310): an order only ever goes to its own run's account. The database refuses
  // one that doesn't too (migration 0103); this says so in words first.
  const [run] = await tx
    .select({ accountId: strategyRuntimes.accountId, mode: strategyRuntimes.mode })
    .from(strategyRuntimes)
    .where(eq(strategyRuntimes.id, intent.runtimeId));
  // A run this tenant can't see is left to the foreign key, which refuses it.
  if (run && run.accountId !== intent.accountId) {
    throw new OrderError(
      'account_mismatch',
      "This order names an account other than its run's account, so it was refused",
    );
  }
  const [row] = await tx
    .insert(orderIntents)
    .values({
      userId,
      runtimeId: intent.runtimeId,
      strategyId: intent.strategyId,
      versionId: intent.versionId,
      cycleId: intent.cycleId,
      phase: intent.phase,
      plannedOrderId: intent.plannedOrderId ?? null,
      attempt: intent.attempt,
      legLabel: intent.legLabel,
      triggerEventId: intent.triggerEventId ?? null,
      scheduledActionId: intent.scheduledActionId ?? null,
      eligibleAt: new Date(intent.eligibleAt),
      accountId: intent.accountId,
      instrumentId: intent.instrumentId,
      side: intent.side,
      direction: intent.direction,
      quantity: intent.quantity,
      orderType: intent.orderType,
      limitPrice: intent.limitPrice ?? null,
      stopPrice: intent.stopPrice ?? null,
      timeInForce: intent.timeInForce,
      extendedHours: intent.extendedHours,
      referencePrice: intent.referencePrice,
      risk: intent.risk,
      idempotencyKey: intent.idempotencyKey,
      source: intent.source,
      closeReason: intent.closeReason?.trim().slice(0, 1000) ?? null,
      pricedByFeedId: intent.pricedByFeedId ?? null,
      referenceDetail: intent.referenceDetail ?? null,
      optionDetail: intent.optionDetail ?? null,
      orderGroupId: intent.orderGroupId ?? null,
      // Paper or live as its run (and so its account) is (ADR 0109).
      mode: run?.mode ?? 'paper',
    })
    .onConflictDoNothing({ target: [orderIntents.userId, orderIntents.idempotencyKey] })
    .returning({ id: orderIntents.id });

  if (!row) {
    const [existing] = await tx
      .select({ id: orderIntents.id, state: brokerOrders.state })
      .from(orderIntents)
      .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
      .where(
        and(
          eq(orderIntents.userId, userId),
          eq(orderIntents.idempotencyKey, intent.idempotencyKey),
        ),
      );
    if (!existing) throw new OrderError('not_found', 'The existing order could not be read');
    return { intentId: existing.id, created: false, state: existing.state };
  }

  // Planned → pending risk check → ready or rejected, all within this transaction.
  const pending = transitionOrder('planned', 'pending_risk');
  const state = transitionOrder(pending, intent.risk.ok ? 'ready' : 'rejected');
  const now = new Date();
  await tx.insert(brokerOrders).values({
    intentId: row.id,
    userId,
    state,
    reason: intent.risk.ok ? null : `Risk check failed: ${intent.risk.code ?? 'unknown'}`,
    terminalAt: state === 'rejected' ? now : null,
  });
  await tx.insert(orderEvents).values({
    userId,
    intentId: row.id,
    source: 'app',
    fromState: 'planned',
    toState: state,
    payload: { kind: 'risk_check', risk: intent.risk },
  });
  // N506, N510: a budget deferral, a no-pick or a sit-out day is listed, never announced.
  if (
    state === 'rejected' &&
    !(UNCOUNTED_OPTION_CODES as readonly string[]).includes(intent.risk.code ?? '')
  ) {
    // The notification gives the check that refused it, in words with its figures (N287).
    await announceOrderChange(
      tx,
      row.id,
      'pending_risk',
      state,
      `Risk check failed: ${intent.risk.code ?? 'unknown'}`,
      riskRefusalText(intent.risk) ?? undefined,
    );
  }
  await recordAudit(tx, {
    userId,
    actorType: intent.source === 'user' ? 'user' : 'system',
    action: intent.risk.ok ? 'order.risk_approved' : 'order.risk_rejected',
    resourceType: 'order_intent',
    resourceId: row.id,
    context: {
      runtimeId: intent.runtimeId,
      cycleId: intent.cycleId,
      phase: intent.phase,
      riskCode: intent.risk.code ?? null,
    },
  });
  return { intentId: row.id, created: true, state };
}

async function lockOrder(tx: Transaction, intentId: string) {
  const [row] = await tx
    .select({
      state: brokerOrders.state,
      quantity: orderIntents.quantity,
      userId: brokerOrders.userId,
    })
    .from(brokerOrders)
    .innerJoin(orderIntents, eq(orderIntents.id, brokerOrders.intentId))
    .where(eq(brokerOrders.intentId, intentId))
    .for('update', { of: brokerOrders });
  if (!row) throw new OrderError('not_found', 'Order not found');
  return row;
}

/** Records that a ready order was handed to the broker. */
export async function markOrderSubmitted(
  tx: Transaction,
  intentId: string,
  brokerOrderId: string,
): Promise<void> {
  const row = await lockOrder(tx, intentId);
  // A broker update can arrive before the submit call returns; it already moved the order on.
  if (row.state !== 'ready') {
    await tx.update(brokerOrders).set({ brokerOrderId }).where(eq(brokerOrders.intentId, intentId));
    return;
  }
  const to = transitionOrder(row.state, 'submitted');
  await tx
    .update(brokerOrders)
    .set({ state: to, brokerOrderId, submittedAt: new Date() })
    .where(eq(brokerOrders.intentId, intentId));
  await tx.insert(orderEvents).values({
    userId: row.userId,
    intentId,
    source: 'app',
    fromState: row.state,
    toState: to,
    payload: { kind: 'submitted', brokerOrderId },
  });
}

/** Records that submission failed before the broker accepted the order. */
export async function markOrderFailed(
  tx: Transaction,
  intentId: string,
  reason: string,
  options: {
    /**
     * N685: who refused it. `broker` = the broker answered the send with a
     * refusal (no broker order exists); `app` = the app refused it before
     * sending. Absent on older records.
     */
    by?: 'broker' | 'app' | undefined;
    /** False when the caller tells it in its own words (an incident's notice). */
    notify?: boolean | undefined;
  } = {},
): Promise<void> {
  const row = await lockOrder(tx, intentId);
  if (isTerminalOrderState(row.state)) return;
  // N827: a failed order always says why; the broker's empty answer is named as such.
  const why = reason.trim() || 'No reason was given';
  const to = transitionOrder(row.state, 'failed');
  await tx
    .update(brokerOrders)
    .set({ state: to, reason: why.slice(0, 500), terminalAt: new Date() })
    .where(eq(brokerOrders.intentId, intentId));
  await tx.insert(orderEvents).values({
    userId: row.userId,
    intentId,
    source: 'app',
    fromState: row.state,
    toState: to,
    payload: {
      kind: 'submit_failed',
      reason: why.slice(0, 500),
      ...(options.by ? { by: options.by } : {}),
    },
  });
  await announceOrderChange(tx, intentId, row.state, to, why, undefined, {
    notify: options.notify ?? true,
  });
}

/**
 * N685: until when the app waits to send this order again after the broker
 * first refused it as a potential wash trade, or null if it never did.
 */
export async function sendWaitUntil(tx: Transaction, intentId: string): Promise<Date | null> {
  const [row] = await tx
    .select({ until: sql<string | null>`${orderEvents.payload} ->> 'until'` })
    .from(orderEvents)
    .where(
      and(
        eq(orderEvents.intentId, intentId),
        sql`${orderEvents.payload} ->> 'kind' = 'send_waiting'`,
      ),
    )
    .orderBy(asc(orderEvents.seq))
    .limit(1);
  return row?.until ? new Date(row.until) : null;
}

/**
 * N685: records that a ready order stays ready after the broker refused it as
 * a potential wash trade: it is sent again on later passes until `until`.
 */
export async function recordSendWait(
  tx: Transaction,
  intentId: string,
  input: { reason: string; until: Date },
): Promise<void> {
  const row = await lockOrder(tx, intentId);
  await tx.insert(orderEvents).values({
    userId: row.userId,
    intentId,
    source: 'app',
    fromState: row.state,
    toState: row.state,
    payload: {
      kind: 'send_waiting',
      reason: input.reason.slice(0, 500),
      until: input.until.toISOString(),
    },
  });
}

/**
 * A line on an order's record that changes nothing about its state, e.g. that
 * it is held for the account's open batch (N686). `payload.kind` names it.
 */
export async function recordOrderNote(
  tx: Transaction,
  intentId: string,
  payload: { kind: string } & Record<string, unknown>,
): Promise<void> {
  const row = await lockOrder(tx, intentId);
  await tx.insert(orderEvents).values({
    userId: row.userId,
    intentId,
    source: 'app',
    fromState: row.state,
    toState: row.state,
    payload,
  });
}

/** Whether an order's record already has a note of this kind (N827: one line, not one per pass). */
export async function hasOrderNote(
  tx: Transaction,
  intentId: string,
  kind: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ seq: orderEvents.seq })
    .from(orderEvents)
    .where(
      and(eq(orderEvents.intentId, intentId), sql`${orderEvents.payload} ->> 'kind' = ${kind}`),
    )
    .limit(1);
  return !!row;
}

const BROKER_STATES: readonly OrderState[] = [
  'ready',
  'submitted',
  'acknowledged',
  'partially_filled',
  'filled',
  'canceled',
  'expired',
];

export interface AppliedUpdates {
  state: OrderState;
  /** Updates that were new; repeats of earlier ones are ignored. */
  applied: number;
}

/**
 * Applies broker updates to an order (§8.4, §8.5). Each update is stored once,
 * by its broker event id; the state is then re-derived from every stored update.
 */
export async function applyBrokerUpdates(
  tx: Transaction,
  intentId: string,
  updates: readonly BrokerUpdate[],
  /** `app`: fills the app booked itself, from the account's open batch (N686). */
  source: 'broker' | 'reconciliation' | 'app' = 'broker',
): Promise<AppliedUpdates> {
  const row = await lockOrder(tx, intentId);
  const stored = await tx
    .select({ payload: orderEvents.payload })
    .from(orderEvents)
    .where(eq(orderEvents.intentId, intentId))
    .orderBy(asc(orderEvents.seq));
  const known = stored
    .map((e) => e.payload as { kind?: string; update?: BrokerUpdate })
    .filter((p) => p.kind === 'broker_update' && p.update)
    .map((p) => p.update as BrokerUpdate);
  // Orders the app rejected or failed itself never reached a broker.
  if (!BROKER_STATES.includes(row.state) && known.length === 0) {
    throw new OrderError('invalid_state', `An order in state ${row.state} has no broker updates`);
  }
  const seen = new Set(known.map((u) => u.eventId));
  const quantity = new Decimal(row.quantity);

  let state = row.state;
  let applied = 0;
  for (const update of updates) {
    if (seen.has(update.eventId)) continue;
    seen.add(update.eventId);
    known.push(update);
    applied += 1;
    const view = deriveBrokerOrder(quantity, known);
    await tx.insert(orderEvents).values({
      userId: row.userId,
      intentId,
      source,
      fromState: state,
      toState: view.state,
      brokerEventId: update.eventId,
      payload: { kind: 'broker_update', update },
      providerAt: new Date(update.at),
    });
    if (update.kind === 'fill' && update.fill) {
      await tx
        .insert(fills)
        .values({
          userId: row.userId,
          intentId,
          brokerFillId: update.eventId,
          quantity: update.fill.quantity,
          price: update.fill.price,
          fee: update.fill.fee,
          filledAt: new Date(update.at),
          ...(update.fill.kind ? { kind: update.fill.kind } : {}),
        })
        .onConflictDoNothing();
    }
    state = view.state;
  }
  if (applied === 0) return { state, applied };

  const view = deriveBrokerOrder(quantity, known);
  // N670: a cancel the app or a person asked for is theirs, not Alpaca's; the
  // record keeps who asked and why. Only a cancel nobody here asked for reads
  // "Canceled at Alpaca".
  if (view.state === 'canceled') {
    const asked = await cancelAsked(tx, intentId);
    if (asked) view.reason = asked;
  }
  const date = (v: string | undefined) => (v === undefined ? null : new Date(v));
  await tx
    .update(brokerOrders)
    .set({
      state: view.state,
      rawStatus: view.rawStatus ?? null,
      filledQuantity: view.filledQuantity.toString(),
      averagePrice: view.averagePrice?.toString() ?? null,
      fees: view.fees.toString(),
      overfilled: view.overfilled,
      reason: view.reason?.slice(0, 500) ?? null,
      acknowledgedAt: date(view.acknowledgedAt),
      filledAt: date(view.filledAt),
      terminalAt: date(view.terminalAt),
    })
    .where(eq(brokerOrders.intentId, intentId));
  if (view.state !== row.state) {
    await announceOrderChange(tx, intentId, row.state, view.state, view.reason);
  }
  return { state: view.state, applied };
}

const ANNOUNCED: Partial<
  Record<OrderState, 'filled' | 'partial_fill' | 'order_rejected' | 'order_canceled' | null>
> = {
  partially_filled: 'partial_fill',
  filled: 'filled',
  rejected: 'order_rejected',
  failed: 'order_rejected',
  // Only a cancel the app asked for, e.g. the price collar at the open (N287).
  canceled: 'order_canceled',
  expired: null,
};

/**
 * N670: who asked for an order's cancel and why, in words for its record:
 * "Canceled by the app: …" for the app's own, the person's reason as given
 * ("Canceled by you"), or null when nobody here asked (the broker canceled it).
 */
async function cancelAsked(tx: Transaction, intentId: string): Promise<string | null> {
  const [row] = await tx
    .select({
      source: orderEvents.source,
      reason: sql<string | null>`${orderEvents.payload} ->> 'reason'`,
    })
    .from(orderEvents)
    .where(
      and(
        eq(orderEvents.intentId, intentId),
        inArray(sql<string>`${orderEvents.payload} ->> 'kind'`, [
          'cancel_requested',
          'canceled_before_submit',
        ]),
      ),
    )
    .orderBy(desc(orderEvents.receivedAt))
    .limit(1);
  if (!row) return null;
  if (row.source === 'app') {
    const why = row.reason?.replace(/^Canceled:\s*/, '').trim();
    return why ? `Canceled by the app: ${why}` : 'Canceled by the app';
  }
  return row.reason ?? 'Canceled at your request';
}

/**
 * The reason the app gave when it canceled an order itself (the price collar,
 * a timeout), or null when a person canceled it or the broker did (N287).
 */
async function appCancelReason(tx: Transaction, intentId: string): Promise<string | null> {
  const [row] = await tx
    .select({ reason: sql<string | null>`${orderEvents.payload} ->> 'reason'` })
    .from(orderEvents)
    .where(
      and(
        eq(orderEvents.intentId, intentId),
        eq(orderEvents.source, 'app'),
        inArray(sql<string>`${orderEvents.payload} ->> 'kind'`, [
          'cancel_requested',
          'canceled_before_submit',
        ]),
      ),
    )
    .orderBy(desc(orderEvents.receivedAt))
    .limit(1);
  return row ? (row.reason ?? 'The app canceled it.') : null;
}

/**
 * Audit record and in-app notification for an order reaching a state people
 * care about (§16.2, §16.3): fills, rejections, failures, cancels, expiry.
 * The notification names the order's actual outcome (N287): refused by the
 * risk check (with the check and its figures), rejected by the broker, not
 * sent, or canceled by the app (with the app's reason, e.g. the price collar).
 */
export async function announceOrderChange(
  tx: Transaction,
  intentId: string,
  from: OrderState,
  to: OrderState,
  reason?: string | undefined,
  /** The reason in words for the notification, when `reason` is a code. */
  reasonText?: string | undefined,
  options: { notify?: boolean } = {},
): Promise<void> {
  if (!(to in ANNOUNCED)) return;
  const [o] = await tx
    .select({
      userId: orderIntents.userId,
      strategyId: orderIntents.strategyId,
      strategyName: strategyLabelSql,
      legLabel: orderIntents.legLabel,
      symbol: instruments.symbol,
      quantity: orderIntents.quantity,
      source: orderIntents.source,
      filled: brokerOrders.filledQuantity,
      averagePrice: brokerOrders.averagePrice,
    })
    .from(orderIntents)
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .leftJoin(strategies, eq(strategies.id, orderIntents.strategyId))
    .leftJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .where(eq(orderIntents.id, intentId));
  if (!o) return;
  await recordAudit(tx, {
    userId: o.userId,
    actorType: 'system',
    action: `order.${to}`,
    resourceType: 'order_intent',
    resourceId: intentId,
    context: { fromState: from, ...(reason ? { reason: reason.slice(0, 200) } : {}) },
  });
  // §7.2 (N469): a broker refusal for want of buying power is an account-level alert too.
  if ((to === 'rejected' && from !== 'pending_risk') || to === 'failed') {
    const refusal = buyingPowerRefusal(reason);
    if (refusal) await noteBuyingPowerRefusal(tx, intentId, refusal);
  }
  const kind = ANNOUNCED[to];
  if (!kind || options.notify === false) return;
  const leg = `${o.legLabel} (${o.symbol ?? 'order'})`;
  const what = `${leg} for ${o.strategyName ?? 'a strategy'}`;
  const price = o.averagePrice ? ` at an average of $${o.averagePrice}` : '';
  const why = (reasonText ?? reason)?.slice(0, 300);
  let title: string;
  let body: string;
  if (kind === 'filled') {
    title = `${o.legLabel} filled`;
    body = `${what}: ${o.filled} filled${price}.`;
  } else if (kind === 'partial_fill') {
    title = `${o.legLabel} partly filled`;
    body = `${what}: ${o.filled} of ${o.quantity} filled so far${price}.`;
  } else if (kind === 'order_canceled') {
    const appReason = await appCancelReason(tx, intentId);
    // A person's own cancel, or one the broker made, is not announced.
    if (appReason === null) return;
    title = `${leg} canceled by the app`;
    body = `${what} was canceled before it filled: ${appReason.slice(0, 300)}`;
  } else if (to === 'failed') {
    title = `${leg} could not be sent`;
    body = `${what}${why ? `: ${why}` : '.'}`;
  } else if (from === 'pending_risk') {
    title = `${leg} refused by the risk check`;
    body = `${what} was never sent. ${why ? `Risk check: ${why}.` : ''}`.trim();
  } else {
    title = `${leg} rejected by the broker`;
    body = `${what}${why ? `: ${why}` : '.'}`;
  }
  await notify(tx, {
    userId: o.userId,
    kind,
    title,
    body,
    link: `/orders?strategy=${o.strategyId}`,
    resourceType: 'order_intent',
    resourceId: intentId,
    // A partial fill is announced once per order, not once per fill.
    dedupeKey: `order:${intentId}:${kind}`,
  });
}

export interface OrderTimelineEntry {
  source: string;
  fromState: OrderState | null;
  toState: OrderState | null;
  payload: unknown;
  providerAt: Date | null;
  receivedAt: Date;
}

export async function getOrderTimeline(
  tx: Transaction,
  intentId: string,
): Promise<OrderTimelineEntry[]> {
  return tx
    .select({
      source: orderEvents.source,
      fromState: orderEvents.fromState,
      toState: orderEvents.toState,
      payload: orderEvents.payload,
      providerAt: orderEvents.providerAt,
      receivedAt: orderEvents.receivedAt,
    })
    .from(orderEvents)
    .where(eq(orderEvents.intentId, intentId))
    .orderBy(asc(orderEvents.seq));
}
