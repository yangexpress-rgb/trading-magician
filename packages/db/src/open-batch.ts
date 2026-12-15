import {
  allocateBatch,
  batchTieOut,
  deriveBrokerOrder,
  isTerminalOrderState,
  netOfBatch,
  type BatchMember,
  type BrokerUpdate,
  type Direction,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Transaction } from './client';
import { applyBrokerUpdates, recordOrderNote } from './orders';
import {
  brokerOrders,
  instruments,
  openBatches,
  openBatchMembers,
  openBatchOrders,
  orderEvents,
  orderIntents,
  strategies,
} from './schema';
import { strategyLabelSql } from './strategy-label';

/**
 * The account's open batch (N686, ADR 0189; O-049): orders decided while the
 * market is closed are held in the app until 9:27 AM ET. Where runs on one
 * account go opposite ways in one symbol, only the net goes to the broker, as
 * one market-on-open order, and every run's order is booked in full at one
 * price. See `@tm/domain` open-batch for the rules.
 */

/** An order held for its account's open batch: its `open_batch_held` note. */
export interface HeldForBatch {
  intentId: string;
  runtimeId: string;
  strategyLabel: string;
  accountId: string;
  instrumentId: string;
  symbol: string;
  phase: string;
  side: string;
  direction: Direction;
  quantity: string;
  referencePrice: string;
  /** The session it is held for (New York date). */
  session: string;
  decidedAt: number;
  /** An Entry's price collar, checked against a pre-open quote at the batch. */
  collarPct?: string | undefined;
}

export const HELD_KIND = 'open_batch_held';

/** Notes an order held for its account's open batch (sent or netted at 9:27 AM ET). */
export async function holdForOpenBatch(
  tx: Transaction,
  intentId: string,
  input: { session: string; decidedAt: Date; collarPct?: string | undefined; joined?: boolean },
): Promise<void> {
  await recordOrderNote(tx, intentId, {
    kind: HELD_KIND,
    session: input.session,
    decidedAt: input.decidedAt.toISOString(),
    ...(input.collarPct ? { collarPct: input.collarPct } : {}),
    ...(input.joined ? { joined: true } : {}),
  });
}

/**
 * Orders on the accounts still held for an open batch: recorded and held, not
 * sent, not canceled and not yet netted. `upTo` keeps those for that session
 * or an earlier one.
 */
export async function heldForBatch(
  tx: Transaction,
  accountIds: readonly string[],
  options: { upTo?: string; instrumentId?: string } = {},
): Promise<HeldForBatch[]> {
  if (accountIds.length === 0) return [];
  const rows = await tx
    .select({
      intentId: orderIntents.id,
      runtimeId: orderIntents.runtimeId,
      strategyLabel: strategyLabelSql,
      accountId: orderIntents.accountId,
      instrumentId: orderIntents.instrumentId,
      symbol: instruments.symbol,
      phase: orderIntents.phase,
      side: orderIntents.side,
      direction: orderIntents.direction,
      quantity: orderIntents.quantity,
      referencePrice: orderIntents.referencePrice,
      payload: orderEvents.payload,
    })
    .from(orderEvents)
    .innerJoin(orderIntents, eq(orderIntents.id, orderEvents.intentId))
    .innerJoin(brokerOrders, eq(brokerOrders.intentId, orderIntents.id))
    .innerJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .leftJoin(strategies, eq(strategies.id, orderIntents.strategyId))
    .leftJoin(openBatchMembers, eq(openBatchMembers.intentId, orderIntents.id))
    .where(
      and(
        inArray(orderIntents.accountId, [...accountIds]),
        sql`${orderEvents.payload}->>'kind' = ${HELD_KIND}`,
        eq(brokerOrders.state, 'ready'),
        isNull(brokerOrders.brokerOrderId),
        isNull(brokerOrders.cancelRequestedAt),
        isNull(openBatchMembers.id),
        options.instrumentId ? eq(orderIntents.instrumentId, options.instrumentId) : undefined,
      ),
    );
  const out: HeldForBatch[] = [];
  for (const r of rows) {
    const p = r.payload as { session?: string; decidedAt?: string; collarPct?: string };
    if (!p.session || !p.decidedAt) continue;
    if (options.upTo && p.session > options.upTo) continue;
    out.push({
      intentId: r.intentId,
      runtimeId: r.runtimeId,
      strategyLabel: r.strategyLabel ?? 'A strategy',
      accountId: r.accountId,
      instrumentId: r.instrumentId,
      symbol: r.symbol,
      phase: r.phase,
      side: r.side,
      direction: r.direction as Direction,
      quantity: r.quantity,
      referencePrice: r.referencePrice,
      session: p.session,
      decidedAt: Date.parse(p.decidedAt),
      collarPct: p.collarPct,
    });
  }
  return out;
}

/** Whether the account's batch for the session has been put together. */
export async function openBatchFormed(
  tx: Transaction,
  accountId: string,
  sessionDate: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: openBatches.id })
    .from(openBatches)
    .where(and(eq(openBatches.accountId, accountId), eq(openBatches.sessionDate, sessionDate)));
  return !!row;
}

/** Intents in an open batch order not yet booked: never sent on their own, never canceled. */
export async function unbookedBatchMembers(
  tx: Transaction,
  accountIds: readonly string[],
): Promise<Set<string>> {
  if (accountIds.length === 0) return new Set();
  const rows = await tx
    .select({ intentId: openBatchMembers.intentId })
    .from(openBatchMembers)
    .innerJoin(openBatchOrders, eq(openBatchOrders.id, openBatchMembers.batchOrderId))
    .where(
      and(
        inArray(openBatchOrders.accountId, [...accountIds]),
        sql`${openBatchOrders.state} <> 'booked'`,
      ),
    );
  return new Set(rows.map((r) => r.intentId));
}

/** Whether an intent is in an open batch order not yet booked (its cancel waits for the booking). */
export async function inUnbookedBatch(tx: Transaction, intentId: string): Promise<boolean> {
  const [row] = await tx
    .select({ state: openBatchOrders.state })
    .from(openBatchMembers)
    .innerJoin(openBatchOrders, eq(openBatchOrders.id, openBatchMembers.batchOrderId))
    .where(eq(openBatchMembers.intentId, intentId));
  return !!row && row.state !== 'booked';
}

export interface FormedBatchOrder {
  id: string;
  instrumentId: string;
  symbol: string;
  direction: Direction | undefined;
  quantity: Decimal;
  clientOrderId: string;
  members: HeldForBatch[];
}

/**
 * Puts the account's batch together for a session: one row for the batch, and
 * for each symbol where runs go opposite ways one batch order with its
 * members. A symbol traded one way only is left to each run to send. Returns
 * the batch orders; those with a direction are to be sent.
 */
export async function formOpenBatch(
  tx: Transaction,
  input: {
    userId: string;
    accountId: string;
    sessionDate: string;
    /** Each symbol's held orders, collar refusals already left out. */
    groups: ReadonlyMap<string, HeldForBatch[]>;
    sendsAtOpen: boolean;
  },
): Promise<FormedBatchOrder[] | undefined> {
  const [batch] = await tx
    .insert(openBatches)
    .values({ userId: input.userId, accountId: input.accountId, sessionDate: input.sessionDate })
    .onConflictDoNothing()
    .returning({ id: openBatches.id });
  if (!batch) return undefined;
  const out: FormedBatchOrder[] = [];
  for (const [instrumentId, members] of input.groups) {
    const sides = new Set(members.map((m) => m.direction));
    if (sides.size < 2) continue;
    const net = netOfBatch(members.map((m) => ({ ...m, quantity: new Decimal(m.quantity) })));
    const clientOrderId = `tmb-${crypto.randomUUID()}`;
    const symbol = members[0]?.symbol ?? '?';
    const [row] = await tx
      .insert(openBatchOrders)
      .values({
        userId: input.userId,
        batchId: batch.id,
        accountId: input.accountId,
        instrumentId,
        symbol,
        direction: net.direction ?? null,
        quantity: net.quantity.toString(),
        clientOrderId,
        atOpen: !!net.direction && input.sendsAtOpen,
        state: net.direction ? 'pending' : 'awaiting_price',
      })
      .returning({ id: openBatchOrders.id });
    if (!row) continue;
    const id = row.id;
    for (const m of members) {
      await tx.insert(openBatchMembers).values({
        userId: input.userId,
        batchOrderId: id,
        intentId: m.intentId,
        direction: m.direction,
        quantity: m.quantity,
      });
      await recordOrderNote(tx, m.intentId, {
        kind: 'open_batch_netted',
        symbol,
        buys: net.buy.toString(),
        sells: net.sell.toString(),
        net: net.direction ? { direction: net.direction, quantity: net.quantity.toString() } : null,
        atOpen: input.sendsAtOpen,
        against: [
          ...new Set(
            members.filter((o) => o.direction !== m.direction).map((o) => o.strategyLabel),
          ),
        ],
      });
    }
    out.push({
      id,
      instrumentId,
      symbol,
      direction: net.direction,
      quantity: net.quantity,
      clientOrderId,
      members,
    });
  }
  return out;
}

export async function markBatchOrderSent(
  tx: Transaction,
  id: string,
  brokerOrderId: string,
  at: Date,
): Promise<void> {
  await tx
    .update(openBatchOrders)
    .set({ state: 'sent', brokerOrderId, sentAt: at })
    .where(eq(openBatchOrders.id, id));
}

/** The broker refused the net order: what crosses is still booked, at the official open. */
export async function markBatchOrderRefused(
  tx: Transaction,
  id: string,
  reason: string,
): Promise<void> {
  await tx
    .update(openBatchOrders)
    .set({ state: 'awaiting_price', reason: reason.slice(0, 500) })
    .where(eq(openBatchOrders.id, id));
}

export interface BatchOrderRow {
  id: string;
  accountId: string;
  instrumentId: string;
  symbol: string;
  direction: Direction | null;
  quantity: string;
  clientOrderId: string;
  brokerOrderId: string | null;
  state: string;
  filledQuantity: string;
  averagePrice: string | null;
  reason: string | null;
}

const batchOrderColumns = {
  id: openBatchOrders.id,
  accountId: openBatchOrders.accountId,
  instrumentId: openBatchOrders.instrumentId,
  symbol: openBatchOrders.symbol,
  direction: openBatchOrders.direction,
  quantity: openBatchOrders.quantity,
  clientOrderId: openBatchOrders.clientOrderId,
  brokerOrderId: openBatchOrders.brokerOrderId,
  state: openBatchOrders.state,
  filledQuantity: openBatchOrders.filledQuantity,
  averagePrice: openBatchOrders.averagePrice,
  reason: openBatchOrders.reason,
};

const asRow = (r: Omit<BatchOrderRow, 'direction'> & { direction: string | null }) =>
  ({ ...r, direction: r.direction as Direction | null }) satisfies BatchOrderRow;

/** Batch orders by their client order id at the broker. */
export async function batchOrdersByClientId(
  tx: Transaction,
  clientOrderIds: readonly string[],
): Promise<Map<string, BatchOrderRow>> {
  if (clientOrderIds.length === 0) return new Map();
  const rows = await tx
    .select(batchOrderColumns)
    .from(openBatchOrders)
    .where(inArray(openBatchOrders.clientOrderId, [...clientOrderIds]));
  return new Map(rows.map((r) => [r.clientOrderId, asRow(r)]));
}

/** The account's batch orders in a state: `pending`, `sent` or `awaiting_price`. */
export async function batchOrdersIn(
  tx: Transaction,
  accountId: string,
  state: 'pending' | 'sent' | 'awaiting_price',
): Promise<BatchOrderRow[]> {
  const rows = await tx
    .select(batchOrderColumns)
    .from(openBatchOrders)
    .where(and(eq(openBatchOrders.accountId, accountId), eq(openBatchOrders.state, state)));
  return rows.map(asRow);
}

/** Unfilled quantity of the account's net orders still working, by instrument and side. */
export async function workingBatchQuantities(
  tx: Transaction,
  accountId: string,
): Promise<{ instrumentId: string; direction: Direction; left: Decimal }[]> {
  const rows = await batchOrdersIn(tx, accountId, 'sent');
  return rows.flatMap((r) =>
    r.direction
      ? [
          {
            instrumentId: r.instrumentId,
            direction: r.direction,
            left: Decimal.max(0, new Decimal(r.quantity).minus(r.filledQuantity)),
          },
        ]
      : [],
  );
}

export interface BatchBooking {
  batchOrderId: string;
  /** Entries booked short of their quantity (none at all, or in part). */
  notTaken: { intentId: string; booked: Decimal; reason: string }[];
  tieOut: { members: string; broker: string; ok: boolean };
}

/**
 * Applies the net order's broker updates. Once it has ended, every member is
 * booked: at the net order's average fill price when it filled any, or, when
 * it filled none, left for the official open (`awaiting_price`).
 */
export async function applyBatchOrderUpdates(
  tx: Transaction,
  id: string,
  updates: readonly BrokerUpdate[],
): Promise<{ booking?: BatchBooking | undefined; changed: boolean }> {
  const [row] = await tx
    .select({ ...batchOrderColumns, updates: openBatchOrders.updates })
    .from(openBatchOrders)
    .where(eq(openBatchOrders.id, id))
    .for('update');
  if (!row || row.state !== 'sent') return { changed: false };
  const known = (row.updates as BrokerUpdate[]) ?? [];
  const seen = new Set(known.map((u) => u.eventId));
  const fresh = updates.filter((u) => !seen.has(u.eventId));
  if (fresh.length === 0) return { changed: false };
  const all = [...known, ...fresh];
  const view = deriveBrokerOrder(new Decimal(row.quantity), all);
  await tx
    .update(openBatchOrders)
    .set({
      updates: all,
      filledQuantity: view.filledQuantity.toString(),
      averagePrice: view.averagePrice?.toString() ?? null,
      reason: view.reason?.slice(0, 500) ?? row.reason,
    })
    .where(eq(openBatchOrders.id, id));
  if (!isTerminalOrderState(view.state)) return { changed: true };
  if (view.filledQuantity.gt(0) && view.averagePrice) {
    const booking = await bookBatchOrder(tx, id, {
      price: view.averagePrice,
      source: 'net_fill',
      at: new Date(view.filledAt ?? view.terminalAt ?? Date.now()),
    });
    return { booking, changed: true };
  }
  await tx
    .update(openBatchOrders)
    .set({ state: 'awaiting_price' })
    .where(eq(openBatchOrders.id, id));
  return { changed: true };
}

/**
 * Books every member of a batch order at one price (Yong's rule 4): each run's
 * order fills internally at its full quantity, except on the net side when
 * the net order filled only in part (oldest first). What is not booked is
 * canceled on the order's record with the reason. Stores the tie-out.
 */
export async function bookBatchOrder(
  tx: Transaction,
  id: string,
  input: { price: Decimal.Value; source: string; at: Date },
): Promise<BatchBooking | undefined> {
  const [row] = await tx
    .select(batchOrderColumns)
    .from(openBatchOrders)
    .where(eq(openBatchOrders.id, id))
    .for('update');
  if (!row || row.state === 'booked' || row.state === 'pending') return undefined;
  const members = await tx
    .select({
      intentId: openBatchMembers.intentId,
      direction: openBatchMembers.direction,
      quantity: openBatchMembers.quantity,
      idempotencyKey: orderIntents.idempotencyKey,
      phase: orderIntents.phase,
      strategyLabel: strategyLabelSql,
      payload: orderEvents.payload,
    })
    .from(openBatchMembers)
    .innerJoin(orderIntents, eq(orderIntents.id, openBatchMembers.intentId))
    .leftJoin(strategies, eq(strategies.id, orderIntents.strategyId))
    .leftJoin(
      orderEvents,
      and(
        eq(orderEvents.intentId, openBatchMembers.intentId),
        sql`${orderEvents.payload}->>'kind' = ${HELD_KIND}`,
      ),
    )
    .where(eq(openBatchMembers.batchOrderId, id));
  const asMembers: BatchMember[] = members.map((m) => ({
    intentId: m.intentId,
    direction: m.direction as Direction,
    quantity: new Decimal(m.quantity),
    decidedAt: Date.parse((m.payload as { decidedAt?: string } | null)?.decidedAt ?? '') || 0,
  }));
  const filled = new Decimal(row.filledQuantity);
  const booked = allocateBatch(asMembers, filled);
  const tie = batchTieOut(asMembers, booked, {
    direction: (row.direction ?? undefined) as Direction | undefined,
    filled,
  });
  const price = new Decimal(input.price).toString();
  const at = input.at.toISOString();
  const net = row.direction
    ? {
        direction: row.direction,
        quantity: row.quantity,
        filled: filled.toString(),
        brokerOrderId: row.brokerOrderId,
        reason: row.reason,
      }
    : null;
  const notTaken: BatchBooking['notTaken'] = [];
  for (const m of members) {
    const quantity = new Decimal(m.quantity);
    const got = booked.get(m.intentId) ?? new Decimal(0);
    const against = [
      ...new Set(
        members
          .filter((o) => o.direction !== m.direction)
          .map((o) => o.strategyLabel ?? 'A strategy'),
      ),
    ];
    const side = !row.direction || m.direction !== row.direction ? 'crossed' : 'net';
    await recordOrderNote(tx, m.intentId, {
      kind: 'open_batch_fill',
      side,
      against,
      net,
      price,
      priceSource: input.source,
      booked: got.toString(),
      quantity: quantity.toString(),
    });
    const updates: BrokerUpdate[] = [];
    if (got.gt(0))
      updates.push({
        eventId: `tmb:${id}:${m.intentId}:fill`,
        kind: 'fill',
        rawStatus: 'filled_internally',
        at,
        fill: { quantity: got.toString(), price, fee: '0' },
      });
    if (got.lt(quantity)) {
      const reason = `The account's net order at the open filled ${filled.toString()} of ${row.quantity}${row.reason ? ` (${row.reason})` : ''}, so ${quantity.minus(got).toString()} of this order was not filled`;
      updates.push({
        eventId: `tmb:${id}:${m.intentId}:rest`,
        kind: 'canceled',
        rawStatus: 'not_filled_at_open',
        at,
        reason,
      });
      if (m.phase === 'entry') notTaken.push({ intentId: m.intentId, booked: got, reason });
    }
    await applyBrokerUpdates(tx, m.intentId, updates, 'app');
  }
  const tieOut = {
    members: tie.members.toString(),
    broker: tie.broker.toString(),
    ok: tie.ok,
  };
  await tx
    .update(openBatchOrders)
    .set({
      state: 'booked',
      price,
      priceSource: input.source,
      tieOut,
      bookedAt: input.at,
    })
    .where(eq(openBatchOrders.id, id));
  for (const m of members)
    await tx
      .update(openBatchMembers)
      .set({ bookedQuantity: (booked.get(m.intentId) ?? new Decimal(0)).toString() })
      .where(eq(openBatchMembers.intentId, m.intentId));
  return { batchOrderId: id, notTaken, tieOut };
}

/**
 * The tie-out for an account's batch (acceptance, O-049): for each symbol,
 * runs' signed bookings against the net order's signed fill at the broker.
 */
export async function openBatchTieOut(
  tx: Transaction,
  accountId: string,
  sessionDate: string,
): Promise<
  {
    symbol: string;
    direction: string | null;
    quantity: string;
    filled: string;
    price: string | null;
    priceSource: string | null;
    members: string;
    broker: string;
    ok: boolean;
  }[]
> {
  const rows = await tx
    .select({
      symbol: openBatchOrders.symbol,
      direction: openBatchOrders.direction,
      quantity: openBatchOrders.quantity,
      filled: openBatchOrders.filledQuantity,
      price: openBatchOrders.price,
      priceSource: openBatchOrders.priceSource,
      tieOut: openBatchOrders.tieOut,
    })
    .from(openBatchOrders)
    .innerJoin(openBatches, eq(openBatches.id, openBatchOrders.batchId))
    .where(and(eq(openBatches.accountId, accountId), eq(openBatches.sessionDate, sessionDate)));
  return rows.map((r) => {
    const t = (r.tieOut as { members?: string; broker?: string; ok?: boolean } | null) ?? {};
    return {
      symbol: r.symbol,
      direction: r.direction,
      quantity: r.quantity,
      filled: r.filled,
      price: r.price,
      priceSource: r.priceSource,
      members: t.members ?? '0',
      broker: t.broker ?? '0',
      ok: t.ok ?? false,
    };
  });
}

/** The run behind an order, as an incident names it. */
export async function runOfIntent(tx: Transaction, intentId: string) {
  const [row] = await tx
    .select({
      id: orderIntents.runtimeId,
      userId: orderIntents.userId,
      strategyId: orderIntents.strategyId,
      strategyName: strategyLabelSql,
      accountId: orderIntents.accountId,
    })
    .from(orderIntents)
    .leftJoin(strategies, eq(strategies.id, orderIntents.strategyId))
    .where(eq(orderIntents.id, intentId));
  return row ? { ...row, strategyName: row.strategyName ?? 'A strategy' } : undefined;
}

/**
 * The resend of a batch order the open left short (N733, ADR 0203). Lines on
 * the orders' records carry it, so the timeline shows the chain and a run
 * never resends the same order twice:
 * - `open_batch_at_open` on an order sent on its own as market-on-open;
 * - `open_batch_resend` on the short order, naming its resend;
 * - `open_batch_resend_of` on the resend, naming the order it completes;
 * - `open_batch_no_resend` on a short order that is not resent, with why;
 * - `open_batch_resend_done` on the resend once its outcome is told.
 */
export const AT_OPEN_KIND = 'open_batch_at_open';
export const RESEND_KIND = 'open_batch_resend';
export const RESEND_OF_KIND = 'open_batch_resend_of';
export const NO_RESEND_KIND = 'open_batch_no_resend';
export const RESEND_DONE_KIND = 'open_batch_resend_done';
export const LATE_FILL_KIND = 'open_batch_late_fill';
const RESEND_NOTE_KINDS = [
  HELD_KIND,
  AT_OPEN_KIND,
  RESEND_KIND,
  RESEND_OF_KIND,
  NO_RESEND_KIND,
  RESEND_DONE_KIND,
  LATE_FILL_KIND,
] as const;

/** What the resend needs to know about one of a run's orders (N733). */
export interface BatchResendFacts {
  intentId: string;
  /** The session it was held for, from its `open_batch_held` note; undefined if never held. */
  session: string | undefined;
  /** The order's own broker id (one-way orders). */
  brokerOrderId: string | null;
  cancelRequested: boolean;
  /** The latest note of each resend kind, by kind. */
  notes: Map<string, Record<string, unknown>>;
  /** Netted in a batch order: that order, and what this run's order booked. */
  member?:
    | {
        batchOrderId: string;
        direction: Direction;
        bookedQuantity: string | null;
        batchState: string;
        batchDirection: Direction | null;
        batchQuantity: string;
        batchFilled: string;
        batchBrokerOrderId: string | null;
        /** The net order's own end at the broker, as read: `expired`, `canceled`, `filled`… */
        batchBrokerState: string | undefined;
        batchReason: string | null;
      }
    | undefined;
}

/** The resend facts of some of a run's orders, by order id (N733). */
export async function batchResendFacts(
  tx: Transaction,
  intentIds: readonly string[],
): Promise<Map<string, BatchResendFacts>> {
  const out = new Map<string, BatchResendFacts>();
  if (intentIds.length === 0) return out;
  const ids = [...new Set(intentIds)];
  const notes = await tx
    .select({ intentId: orderEvents.intentId, payload: orderEvents.payload })
    .from(orderEvents)
    .where(
      and(
        inArray(orderEvents.intentId, ids),
        inArray(sql<string>`${orderEvents.payload}->>'kind'`, [...RESEND_NOTE_KINDS]),
      ),
    )
    .orderBy(orderEvents.seq);
  const held = new Set(
    notes.filter((n) => (n.payload as { kind?: string }).kind === HELD_KIND).map((n) => n.intentId),
  );
  const tracked = new Set(notes.map((n) => n.intentId));
  if (tracked.size === 0) return out;
  const orders = await tx
    .select({
      intentId: brokerOrders.intentId,
      brokerOrderId: brokerOrders.brokerOrderId,
      cancelRequestedAt: brokerOrders.cancelRequestedAt,
    })
    .from(brokerOrders)
    .where(inArray(brokerOrders.intentId, [...tracked]));
  const members = held.size
    ? await tx
        .select({
          intentId: openBatchMembers.intentId,
          direction: openBatchMembers.direction,
          bookedQuantity: openBatchMembers.bookedQuantity,
          batchOrderId: openBatchOrders.id,
          batchState: openBatchOrders.state,
          batchDirection: openBatchOrders.direction,
          batchQuantity: openBatchOrders.quantity,
          batchFilled: openBatchOrders.filledQuantity,
          batchBrokerOrderId: openBatchOrders.brokerOrderId,
          batchUpdates: openBatchOrders.updates,
          batchReason: openBatchOrders.reason,
        })
        .from(openBatchMembers)
        .innerJoin(openBatchOrders, eq(openBatchOrders.id, openBatchMembers.batchOrderId))
        .where(inArray(openBatchMembers.intentId, [...held]))
    : [];
  for (const o of orders) {
    out.set(o.intentId, {
      intentId: o.intentId,
      session: undefined,
      brokerOrderId: o.brokerOrderId,
      cancelRequested: o.cancelRequestedAt !== null,
      notes: new Map(),
    });
  }
  for (const n of notes) {
    const f = out.get(n.intentId);
    if (!f) continue;
    const p = n.payload as { kind: string; session?: string } & Record<string, unknown>;
    f.notes.set(p.kind, p);
    if (p.kind === HELD_KIND) f.session = p.session;
  }
  for (const m of members) {
    const f = out.get(m.intentId);
    if (!f) continue;
    const updates = (m.batchUpdates as BrokerUpdate[]) ?? [];
    f.member = {
      batchOrderId: m.batchOrderId,
      direction: m.direction as Direction,
      bookedQuantity: m.bookedQuantity,
      batchState: m.batchState,
      batchDirection: (m.batchDirection ?? null) as Direction | null,
      batchQuantity: m.batchQuantity,
      batchFilled: m.batchFilled,
      batchBrokerOrderId: m.batchBrokerOrderId,
      batchBrokerState:
        updates.length > 0
          ? deriveBrokerOrder(new Decimal(m.batchQuantity), updates).state
          : undefined,
      batchReason: m.batchReason,
    };
  }
  return out;
}

/**
 * Net-side members of the account's batch orders for `sessionDate` that are
 * not booked yet (N733: the 10:00 AM ET bound), with no resend line yet.
 */
export async function unbookedNetMembers(
  tx: Transaction,
  accountId: string,
  sessionDate: string,
): Promise<{ intentId: string; batchOrderId: string; symbol: string; state: string }[]> {
  const rows = await tx
    .select({
      intentId: openBatchMembers.intentId,
      batchOrderId: openBatchOrders.id,
      symbol: openBatchOrders.symbol,
      state: openBatchOrders.state,
      memberDirection: openBatchMembers.direction,
      direction: openBatchOrders.direction,
    })
    .from(openBatchOrders)
    .innerJoin(openBatches, eq(openBatches.id, openBatchOrders.batchId))
    .innerJoin(openBatchMembers, eq(openBatchMembers.batchOrderId, openBatchOrders.id))
    .where(
      and(
        eq(openBatchOrders.accountId, accountId),
        eq(openBatches.sessionDate, sessionDate),
        inArray(openBatchOrders.state, ['pending', 'sent', 'awaiting_price']),
        sql`not exists (select 1 from ${orderEvents} e where e.intent_id = ${openBatchMembers.intentId} and e.payload->>'kind' = ${NO_RESEND_KIND})`,
      ),
    );
  return rows
    .filter((r) => r.direction !== null && r.memberDirection === r.direction)
    .map(({ intentId, batchOrderId, symbol, state }) => ({
      intentId,
      batchOrderId,
      symbol,
      state,
    }));
}

/** N733: the order recorded under an idempotency key, if any. */
export async function intentIdByKey(
  tx: Transaction,
  idempotencyKey: string,
): Promise<string | undefined> {
  const [row] = await tx
    .select({ id: orderIntents.id })
    .from(orderIntents)
    .where(eq(orderIntents.idempotencyKey, idempotencyKey));
  return row?.id;
}
