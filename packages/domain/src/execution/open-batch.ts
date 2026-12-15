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

// ---------------------------------------------------------------------------
// The resend of a batch order the open left short (N733, ADR 0203).
// ---------------------------------------------------------------------------

/**
 * Alpaca paper ends a market-on-open order about 30 seconds after the open
 * with whatever it filled by then (Dec 14–15 2026). What it left is sent once
 * more as a market day order, through the normal order path.
 *
 * One-way orders (sent on their own) resend as soon as the broker reports them
 * ended; if their end is not known by 9:45 AM ET, nothing is resent.
 */
export const RESEND_ONE_WAY_BY_MIN = 15;
/** Netted orders resend once their batch is booked; not booked by 10:00 AM ET, nothing is. */
export const RESEND_NETTED_BY_MIN = 30;

/** The broker's ends that start a resend (the brief's trigger): nothing else does. */
const RESEND_TRIGGERS = ['expired', 'canceled'];

export type ResendDecision =
  | { kind: 'none' }
  | { kind: 'wait' }
  | { kind: 'resend'; quantity: Decimal; brokerFilled: Decimal }
  | { kind: 'no_resend'; code: NoResendCode; reason: string };

export type NoResendCode =
  | 'unknown_by_945'
  | 'not_booked_by_1000'
  | 'not_expired'
  | 'fill_mismatch'
  | 'net_not_sent'
  | 'session_over';

export interface ResendInput {
  now: number;
  /** The session's open (epoch ms). */
  open: number;
  /** The session's close (epoch ms). */
  close: number;
  /** The run's order. */
  ordered: Decimal;
  /** What the app recorded filled (or booked) on it. */
  appFilled: Decimal;
  /** Whether the app has the run's order as ended. */
  appTerminal: boolean;
  /** One-way: the broker's own view of the run's order; undefined when it could not be read. */
  broker?: { status: string; terminal: boolean; quantity: Decimal; filled: Decimal } | undefined;
  /** Netted: the batch order the run's order was netted in. */
  netted?:
    | {
        booked: boolean;
        /** Whether a net order went to the broker. */
        sent: boolean;
        netQuantity: Decimal;
        /** The broker's own view of the net order; undefined when it could not be read. */
        broker?:
          { status: string; terminal: boolean; quantity: Decimal; filled: Decimal } | undefined;
        /** What the batch booked from (the net order's fill, as read with the account). */
        recordedFilled: Decimal;
      }
    | undefined;
}

const fmt = (d: Decimal) => d.toString();

/**
 * Whether one of a run's batch orders is resent now, and for how much
 * (Yong's P1 decisions, Dec 15 2026): the resend is sized from the broker's
 * own filled count and never exceeds what the broker confirms unfilled.
 */
export function batchResendDecision(i: ResendInput): ResendDecision {
  if (i.now >= i.close)
    return { kind: 'no_resend', code: 'session_over', reason: 'The session ended first' };
  const bound = i.netted
    ? i.open + RESEND_NETTED_BY_MIN * 60_000
    : i.open + RESEND_ONE_WAY_BY_MIN * 60_000;
  const late = i.now >= bound;
  const waitOr = (code: NoResendCode, reason: string): ResendDecision =>
    late ? { kind: 'no_resend', code, reason } : { kind: 'wait' };
  if (i.appTerminal && i.appFilled.gte(i.ordered)) return { kind: 'none' };
  if (i.netted) {
    const n = i.netted;
    if (!n.booked || !i.appTerminal)
      return waitOr('not_booked_by_1000', 'The batch was not booked by 10:00 AM ET');
    const left = i.ordered.minus(i.appFilled);
    if (left.lte(0)) return { kind: 'none' };
    if (!n.sent)
      return {
        kind: 'no_resend',
        code: 'net_not_sent',
        reason: 'The net order never reached the broker',
      };
    if (!n.broker || !n.broker.terminal)
      return waitOr(
        'not_booked_by_1000',
        'The net order’s end at the broker was not known by 10:00 AM ET',
      );
    if (!RESEND_TRIGGERS.includes(n.broker.status))
      return {
        kind: 'no_resend',
        code: 'not_expired',
        reason: `The net order ended ${n.broker.status} at the broker, not expired or canceled`,
      };
    if (!n.broker.filled.equals(n.recordedFilled))
      return {
        kind: 'no_resend',
        code: 'fill_mismatch',
        reason: `The broker reports ${fmt(n.broker.filled)} filled on the net order, the batch booked from ${fmt(n.recordedFilled)}`,
      };
    const unfilled = n.broker.quantity.minus(n.broker.filled);
    const quantity = Decimal.min(left, unfilled);
    if (quantity.lte(0)) return { kind: 'none' };
    return { kind: 'resend', quantity, brokerFilled: i.appFilled };
  }
  if (!i.appTerminal)
    return waitOr('unknown_by_945', 'Its end at the broker was not known by 9:45 AM ET');
  if (!i.broker || !i.broker.terminal)
    return waitOr('unknown_by_945', 'Its end at the broker was not known by 9:45 AM ET');
  if (!RESEND_TRIGGERS.includes(i.broker.status))
    return {
      kind: 'no_resend',
      code: 'not_expired',
      reason: `It ended ${i.broker.status} at the broker, not expired or canceled`,
    };
  if (!i.broker.filled.equals(i.appFilled))
    return waitOr(
      'fill_mismatch',
      `The broker reports ${fmt(i.broker.filled)} filled, the app recorded ${fmt(i.appFilled)}`,
    );
  const quantity = Decimal.min(
    i.ordered.minus(i.appFilled),
    i.broker.quantity.minus(i.broker.filled),
  );
  if (quantity.lte(0)) return { kind: 'none' };
  return { kind: 'resend', quantity, brokerFilled: i.broker.filled };
}
