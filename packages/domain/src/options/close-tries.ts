import type Decimal from 'decimal.js';
import { nyDate } from '../market/calendar';
import { isTerminalOrderState } from '../execution/order-state';
import type { OrderState } from '../execution/order-state';

/**
 * N667 (ADR 0184): a close of an option contract, or of a sold set, is tried
 * at most this many times a session. A close that ends unfilled (the app
 * canceled it after its re-price, or the broker refused it) counts as a try;
 * once the session's tries are spent the close waits for the next session,
 * where its exit is judged again, and an incident names what blocked it.
 * Expiry-day closes are never capped: the contract must not be left to expire.
 */
export const CLOSE_TRIES_PER_SESSION = 3;

/** The tries of a contract's close this session that ended with nothing filled. */
export function unfilledCloseTries(
  legs: readonly {
    phase: string;
    instrumentId: string;
    state: OrderState;
    filled: Decimal;
    placedAt: number;
  }[],
  instrumentId: string,
  now: Date,
): number {
  const day = nyDate(now);
  return legs.filter(
    (l) =>
      l.phase === 'flatten' &&
      l.instrumentId === instrumentId &&
      isTerminalOrderState(l.state) &&
      l.filled.isZero() &&
      nyDate(new Date(l.placedAt)) === day,
  ).length;
}

/** Whether a close has used up its tries for the session (N667). */
export const closeTriesSpent = (tries: number) => tries >= CLOSE_TRIES_PER_SESSION;

/**
 * "The close of the EEM 58 put … stopped after 3 tries today: <last reason>.
 * It is tried again at the next session, when its exit is judged again."
 */
export function closeBlockedWords(input: {
  what: string;
  closeReason: string;
  tries: number;
  lastReason: string | null;
}): string {
  const last = input.lastReason ? `: the last one ended "${input.lastReason}"` : '';
  return `The close of ${input.what} stopped after ${input.tries} unfilled tries this session${last}. It waits for the next session, where its exit is judged again. Why it closes: ${input.closeReason}`;
}
