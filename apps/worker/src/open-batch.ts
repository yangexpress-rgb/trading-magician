import {
  applyBatchOrderUpdates,
  batchOrdersByClientId,
  batchOrdersIn,
  bookBatchOrder,
  eq,
  formOpenBatch,
  heldForBatch,
  markBatchOrderRefused,
  markBatchOrderSent,
  openBatchFormed,
  recordAudit,
  requestCancel,
  runOfIntent,
  schema,
  type AccountRouting,
  type BatchBooking,
  type BatchOrderRow,
  type HeldForBatch,
  type Transaction,
} from '@tm/db';
import {
  BrokerRejectedError,
  BrokerUnavailableError,
  collarBreach,
  currentBatchSession,
  inRegularSession,
  OPEN_PRICE_WAIT_MS,
  sendsAtOpen,
  type BrokerAdapter,
  type BrokerOrderUpdate,
  type LiveQuoteProvider,
  shownPct,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { flagUnbookedBatches } from './open-batch-resend';

/**
 * The account's open batch in the worker (N686, ADR 0189; O-049). Each pass,
 * for the run's Alpaca paper accounts: at 9:27 AM ET the held orders are put
 * together and each symbol's net goes to Alpaca as one market-on-open order;
 * once it has filled, or at the official open when the orders cancelled out,
 * every run's order is booked. Runs on one account share a per-person lock,
 * so only one pass puts an account's batch together.
 */

type Log = {
  info: (o: object, msg: string) => void;
  warn: (o: object, msg: string) => void;
  error: (o: object, msg: string) => void;
};

/** The opening price of a symbol today and where it came from, once there is one. */
export type OpeningPrice = (
  ref: { instrumentId: string; symbol: string },
  sessionDate: string,
) => Promise<{ price: Decimal; source: string } | undefined>;

export interface OpenBatchContext {
  userId: string;
  accountIds: readonly string[];
  accounts: ReadonlyMap<string, AccountRouting>;
  broker: BrokerAdapter;
  quotes: Pick<LiveQuoteProvider, 'latestQuote' | 'freshQuote'>;
  now: Date;
  logger: Log;
  openingPrice: OpeningPrice;
}

/** Accounts whose orders at the open are batched: Alpaca paper only (v1). */
export function batchesAccount(routing: AccountRouting | undefined): boolean {
  return routing?.provider === 'alpaca' && routing.environment === 'paper';
}

/**
 * Puts the account's batch together when its time has come, sends what has
 * not gone yet, reads the net orders back and books what is due. Returns
 * whether anything on a run's books changed.
 */
export async function runOpenBatch(tx: Transaction, ctx: OpenBatchContext): Promise<boolean> {
  let changed = false;
  const t = ctx.now.getTime();
  for (const accountId of ctx.accountIds) {
    if (!batchesAccount(ctx.accounts.get(accountId))) continue;
    // N733: a batch not booked by 10:00 AM ET is never resent; its runs are told.
    await flagUnbookedBatches(tx, accountId, t, (intentId) => runOfIntent(tx, intentId));
    const times = currentBatchSession(t);
    if (times && !(await openBatchFormed(tx, accountId, times.date))) {
      const held = await heldForBatch(tx, [accountId], { upTo: times.date });
      if (held.length > 0) await form(tx, ctx, accountId, times.date, held);
    }
    for (const b of await batchOrdersIn(tx, accountId, 'pending')) await send(tx, ctx, b);
    // The net orders' updates come with the account's stream (`syncBatchOrders`);
    // after the open they are also asked for directly, so a missed update never strands a booking.
    if (inRegularSession(t))
      for (const b of await batchOrdersIn(tx, accountId, 'sent')) {
        if (!b.brokerOrderId) continue;
        let updates: BrokerOrderUpdate[];
        try {
          updates = await ctx.broker.orderUpdates(accountId, b.brokerOrderId);
        } catch (e) {
          if (e instanceof BrokerUnavailableError || e instanceof BrokerRejectedError) continue;
          throw e;
        }
        const r = await applyBatchOrderUpdates(tx, b.id, updates);
        if (r.booking) await afterBooking(tx, ctx, b, r.booking);
        changed ||= r.changed;
      }
    for (const b of await batchOrdersIn(tx, accountId, 'awaiting_price')) {
      const booking = await bookAtOpen(tx, ctx, b, times?.date);
      if (booking) {
        await afterBooking(tx, ctx, b, booking);
        changed = true;
      }
    }
  }
  return changed;
}

async function form(
  tx: Transaction,
  ctx: OpenBatchContext,
  accountId: string,
  sessionDate: string,
  held: HeldForBatch[],
) {
  const groups = new Map<string, HeldForBatch[]>();
  for (const h of held) {
    // An Entry that joined on a pre-open price is checked against a pre-open
    // quote now: past its collar, it is canceled and stays out of the batch.
    if (h.collarPct && (await collarRefused(tx, ctx, h))) continue;
    groups.set(h.instrumentId, [...(groups.get(h.instrumentId) ?? []), h]);
  }
  const formed = await formOpenBatch(tx, {
    userId: ctx.userId,
    accountId,
    sessionDate,
    groups,
    sendsAtOpen: sendsAtOpen(ctx.now.getTime()),
  });
  if (!formed) return;
  ctx.logger.info(
    {
      event: 'open_batch.formed',
      accountId,
      sessionDate,
      held: held.length,
      netted: formed.map((f) => ({
        symbol: f.symbol,
        net: f.direction ? `${f.direction} ${f.quantity.toString()}` : 'none',
        members: f.members.map((m) => `${m.strategyLabel}: ${m.direction} ${m.quantity}`),
      })),
    },
    'open batch put together',
  );
  for (const f of formed) {
    const [row] = await batchOrdersIn(tx, accountId, 'pending').then((rows) =>
      rows.filter((r) => r.id === f.id),
    );
    if (row) await send(tx, ctx, row);
  }
}

async function collarRefused(
  tx: Transaction,
  ctx: OpenBatchContext,
  h: HeldForBatch,
): Promise<boolean> {
  const ref = { instrumentId: h.instrumentId, symbol: h.symbol };
  const quote = ctx.quotes.freshQuote
    ? await ctx.quotes.freshQuote(ref)
    : await ctx.quotes.latestQuote(ref);
  if (!quote || !h.collarPct) return false;
  const anchor = new Decimal(h.referencePrice);
  const { movePct, breached } = collarBreach(anchor, quote.last, h.collarPct);
  if (!breached) return false;
  const reason = `Price moved ${movePct.toFixed(2)}% before the open, past the ${shownPct(h.collarPct)}% collar (decided at ${anchor.toString()}, ${quote.last.toString()} at 9:27 AM)`;
  await requestCancel(tx, h.intentId, 'app', reason);
  await recordAudit(tx, {
    userId: ctx.userId,
    actorType: 'system',
    action: 'order.collar_blocked',
    resourceType: 'order_intent',
    resourceId: h.intentId,
    context: {
      runtimeId: h.runtimeId,
      openBatch: true,
      anchor: anchor.toString(),
      price: quote.last.toString(),
      priceAt: quote.at,
      collarPct: h.collarPct,
    },
  });
  return true;
}

/** Sends a batch's net order: market-on-open until 9:28 AM ET, a day market order after. */
async function send(tx: Transaction, ctx: OpenBatchContext, b: BatchOrderRow) {
  if (!b.direction) return;
  const atOpen = sendsAtOpen(ctx.now.getTime());
  try {
    const { brokerOrderId } = await ctx.broker.submitOrder({
      clientOrderId: b.clientOrderId,
      accountId: b.accountId,
      instrumentId: b.instrumentId,
      symbol: b.symbol,
      direction: b.direction,
      short: false,
      quantity: b.quantity,
      orderType: 'market',
      timeInForce: 'day',
      extendedHours: false,
      atOpen,
    });
    await markBatchOrderSent(tx, b.id, brokerOrderId, ctx.now);
    await tx
      .update(schema.openBatchOrders)
      .set({ atOpen })
      .where(eq(schema.openBatchOrders.id, b.id));
    ctx.logger.info(
      {
        event: 'open_batch.sent',
        accountId: b.accountId,
        symbol: b.symbol,
        net: `${b.direction} ${b.quantity}`,
        atOpen,
        brokerOrderId,
      },
      'open batch net order sent',
    );
  } catch (e) {
    if (e instanceof BrokerUnavailableError) {
      ctx.logger.warn(
        { batchOrderId: b.id },
        'broker unavailable; open batch order sent again next pass',
      );
      return;
    }
    if (!(e instanceof BrokerRejectedError)) throw e;
    // What crosses is still booked, at the official open; the net side's rest is not filled.
    await markBatchOrderRefused(tx, b.id, `Refused by the broker when sent: ${e.message}`);
    ctx.logger.warn(
      { batchOrderId: b.id, symbol: b.symbol, reason: e.message },
      'broker refused an open batch net order',
    );
  }
}

/**
 * Books a batch order that sent nothing, or whose net order filled nothing, at
 * the official opening auction price, once there is one; after
 * OPEN_PRICE_WAIT_MS without one, at the first in-session price.
 */
async function bookAtOpen(
  tx: Transaction,
  ctx: OpenBatchContext,
  b: BatchOrderRow,
  sessionDate: string | undefined,
): Promise<BatchBooking | undefined> {
  if (!sessionDate) return undefined;
  const times = currentBatchSession(ctx.now.getTime());
  if (!times || ctx.now.getTime() < times.open + 60_000) return undefined;
  const ref = { instrumentId: b.instrumentId, symbol: b.symbol };
  let found: { price: Decimal; source: string } | undefined;
  try {
    found = await ctx.openingPrice(ref, times.date);
  } catch {
    found = undefined;
  }
  if (!found && ctx.now.getTime() >= times.open + OPEN_PRICE_WAIT_MS) {
    const quote = await ctx.quotes.latestQuote(ref);
    if (quote && inRegularSession(Date.parse(quote.at)))
      found = { price: quote.last, source: 'session_price' };
  }
  if (!found) return undefined;
  return bookBatchOrder(tx, b.id, {
    price: found.price,
    source: found.source,
    at: new Date(times.open),
  });
}

/**
 * Applies broker updates for the account's net orders, read with the
 * account's stream. Returns the client order ids that are not batch orders.
 */
export async function syncBatchOrders(
  tx: Transaction,
  ctx: Pick<OpenBatchContext, 'userId' | 'logger'>,
  byClient: ReadonlyMap<string, BrokerOrderUpdate[]>,
): Promise<{ unknown: string[]; changed: boolean }> {
  const batch = await batchOrdersByClientId(tx, [...byClient.keys()]);
  const unknown: string[] = [];
  let changed = false;
  for (const [client, updates] of byClient) {
    const b = batch.get(client);
    if (!b) {
      unknown.push(client);
      continue;
    }
    const r = await applyBatchOrderUpdates(tx, b.id, updates);
    if (r.booking) await afterBooking(tx, ctx, b, r.booking);
    changed ||= r.changed;
  }
  return { unknown, changed };
}

/**
 * Logs the tie-out. What the booking left of a run's order (an Entry or an
 * Exit) is the resend's to tell and send (N733, ADR 0203), on the run's pass.
 */
async function afterBooking(
  _tx: Transaction,
  ctx: Pick<OpenBatchContext, 'logger'>,
  b: Pick<BatchOrderRow, 'id' | 'symbol' | 'accountId'>,
  booking: BatchBooking,
) {
  const log = {
    event: 'open_batch.booked',
    batchOrderId: b.id,
    symbol: b.symbol,
    tieOut: booking.tieOut,
  };
  if (booking.tieOut.ok) ctx.logger.info(log, 'open batch booked');
  else ctx.logger.error(log, 'open batch bookings do not tie out to the broker');
}
