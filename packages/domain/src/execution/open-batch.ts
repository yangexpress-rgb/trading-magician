import Decimal from 'decimal.js';
import { nextOpenAfter, nyDate, regularSession, addDays } from '../market/calendar';
import type { Direction } from './sizing';

/**
 * The account's open batch (N686, ADR 0189; O-049).
 *
 * Several runs share one broker account. Orders decided while the market is
 * closed for the next open (an Exit decided at the 4:05 PM check, an Entry
 * that joins it before the open) are held in the app, not sent. At 9:27 AM ET
 * each account's held market orders are put together: where runs go opposite
 * ways in one symbol, only the net goes to the broker, as one market-on-open
 * order, and every run's order is booked in full, internally, at one price
 * (the net order's fill, or the official opening auction price when the
 * orders cancel out). A symbol traded one way only is sent as each run's own
 * order, market-on-open too.
 */

/** Minutes before the regular open that the batch is put together and sent. */
export const OPEN_BATCH_LEAD_MIN = 3;
/** Alpaca takes market-on-open orders until 9:28 AM ET. */
export const MOO_CUTOFF_LEAD_MIN = 2;
/**
 * Minutes before the open from which an opening Entry decided while closed is
 * recorded on a pre-open price when another run's opposite order is held for
 * the batch, so it can be netted against it.
 */
export const OPEN_BATCH_JOIN_LEAD_MIN = 10;
/**
 * How long after the open the official opening price is waited for, for orders
 * that cancelled out; after that the first in-session price is used.
 */
export const OPEN_PRICE_WAIT_MS = 15 * 60_000;

export interface OpenBatchTimes {
  /** The session's New York date. */
  date: string;
  /** From here an opening Entry may join the batch (9:20 AM ET). */
  joinFrom: number;
  /** The batch is put together and sent (9:27 AM ET). */
  formAt: number;
  /** Last moment a market-on-open order is taken (9:28 AM ET). */
  mooCutoff: number;
  /** The regular open (9:30 AM ET). */
  open: number;
}

/** A session's batch times, or undefined when the market does not open that day. */
export function openBatchTimes(date: string): OpenBatchTimes | undefined {
  const session = regularSession(date);
  if (!session) return undefined;
  const open = Date.parse(session.open);
  return {
    date,
    joinFrom: open - OPEN_BATCH_JOIN_LEAD_MIN * 60_000,
    formAt: open - OPEN_BATCH_LEAD_MIN * 60_000,
    mooCutoff: open - MOO_CUTOFF_LEAD_MIN * 60_000,
    open,
  };
}

/** Whether `t` falls inside a regular session (open inclusive, close exclusive). */
export function inRegularSession(t: number): boolean {
  const session = regularSession(nyDate(new Date(t)));
  return !!session && t >= Date.parse(session.open) && t < Date.parse(session.close);
}

/**
 * The session an order decided at `decidedAt` while the market was closed is
 * for: the next regular open after it. Undefined for an order decided in a
 * session (sent at once, never batched).
 */
export function batchSessionOf(decidedAt: number): string | undefined {
  if (inRegularSession(decidedAt)) return undefined;
  const open = nextOpenAfter(decidedAt);
  return open === undefined ? undefined : nyDate(new Date(open));
}

/**
 * The latest session whose batch time has come by `now`: the batch a held
 * order still unsent at `now` belongs to, or undefined if none in ten days.
 */
export function currentBatchSession(now: number): OpenBatchTimes | undefined {
  let date = nyDate(new Date(now));
  for (let i = 0; i < 10; i++) {
    const times = openBatchTimes(date);
    if (times && times.formAt <= now) return times;
    date = addDays(date, -1);
  }
  return undefined;
}

/** What an order needs to be held for the batch, beside its account being Alpaca paper. */
export interface BatchableOrder {
  source: string;
  orderType: string;
  extendedHours: boolean;
  /** Options orders and combos are never batched. */
  option: boolean;
  grouped: boolean;
}

export function isBatchable(o: BatchableOrder): boolean {
  return (
    o.source === 'strategy' &&
    o.orderType === 'market' &&
    !o.extendedHours &&
    !o.option &&
    !o.grouped
  );
}

/**
 * Whether a batchable order decided at `decidedAt` is still held for its
 * batch at `now`: its batch time has not come yet.
 */
export function heldForBatchAt(decidedAt: number, now: number): boolean {
  const session = batchSessionOf(decidedAt);
  if (!session) return false;
  const times = openBatchTimes(session);
  return !!times && now < times.formAt;
}

/** Whether an opening Entry decided while closed may join the batch at `now`. */
export function joinWindowAt(now: number): boolean {
  if (inRegularSession(now)) return false;
  const session = batchSessionOf(now);
  const times = session ? openBatchTimes(session) : undefined;
  return !!times && now >= times.joinFrom && now < times.formAt;
}

/** Whether an order sent at `now` goes as market-on-open (between 9:27 and 9:28 AM ET). */
export function sendsAtOpen(now: number): boolean {
  if (inRegularSession(now)) return false;
  const session = batchSessionOf(now);
  const times = session ? openBatchTimes(session) : undefined;
  return !!times && now >= times.formAt && now < times.mooCutoff;
}

export interface BatchMember {
  intentId: string;
  direction: Direction;
  quantity: Decimal;
  /** Oldest first on the net side when the net order fills only in part. */
  decidedAt: number;
}

export interface NetOfBatch {
  buy: Decimal;
  sell: Decimal;
  /** Undefined when buys and sells cancel out exactly. */
  direction: Direction | undefined;
  /** What goes to the broker: |buys − sells|. */
  quantity: Decimal;
  /** Crossed internally: the smaller side. */
  crossed: Decimal;
}

/** Buys against sells for one symbol on one account. */
export function netOfBatch(
  members: readonly Pick<BatchMember, 'direction' | 'quantity'>[],
): NetOfBatch {
  let buy = new Decimal(0);
  let sell = new Decimal(0);
  for (const m of members) {
    if (m.direction === 'buy') buy = buy.plus(m.quantity);
    else sell = sell.plus(m.quantity);
  }
  const quantity = buy.minus(sell).abs();
  return {
    buy,
    sell,
    direction: quantity.isZero() ? undefined : buy.gt(sell) ? 'buy' : 'sell',
    quantity,
    crossed: Decimal.min(buy, sell),
  };
}

/**
 * Each member's booked quantity once the net order has filled `netFilled`.
 * The smaller side is crossed in full against the larger; the larger side gets
 * what was crossed plus what the net order filled, oldest order first. With a
 * full fill every order books in full. Members' signed bookings always add up
 * to the net order's signed fill (the tie-out).
 */
export function allocateBatch(
  members: readonly BatchMember[],
  netFilled: Decimal.Value,
): Map<string, Decimal> {
  const net = netOfBatch(members);
  const filled = Decimal.min(new Decimal(netFilled), net.quantity);
  const out = new Map<string, Decimal>();
  let left = net.crossed.plus(filled);
  const order = [...members].sort(
    (a, b) => a.decidedAt - b.decidedAt || (a.intentId < b.intentId ? -1 : 1),
  );
  for (const m of order) {
    if (!net.direction || m.direction !== net.direction) {
      out.set(m.intentId, m.quantity);
      continue;
    }
    const take = Decimal.min(m.quantity, left);
    out.set(m.intentId, take);
    left = left.minus(take);
  }
  return out;
}

/** Signed sum of bookings (buys positive) against the net order's signed fill. */
export function batchTieOut(
  members: readonly Pick<BatchMember, 'intentId' | 'direction'>[],
  booked: ReadonlyMap<string, Decimal>,
  net: { direction: Direction | undefined; filled: Decimal.Value },
): { members: Decimal; broker: Decimal; ok: boolean } {
  let sum = new Decimal(0);
  for (const m of members) {
    const q = booked.get(m.intentId) ?? new Decimal(0);
    sum = m.direction === 'buy' ? sum.plus(q) : sum.minus(q);
  }
  const filled = new Decimal(net.filled);
  const broker = net.direction === 'sell' ? filled.negated() : filled;
  return { members: sum, broker, ok: sum.equals(broker) };
}
