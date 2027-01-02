import { nyDate, regularSession, tradingDaysBetween } from '@tm/domain';

/**
 * N1005 (ADR 0266), Phase 3a-5: the scheduled exit (spec v0.3 section 7, N925). It is sold
 * before the close of session N, counting the entry session as session 1. The decision is made
 * at the end of the bar that ends one hour before that session's close (14:00–15:00 on a
 * regular day, 11:00–12:00 on a 13:00 early close), and it fills at the next bar's open.
 */

const HOUR = 3_600_000;

/** Which session a day is, counting the entry day as 1. */
export function sessionNumber(entryDay: string, day: string): number {
  return tradingDaysBetween(entryDay, day) + 1;
}

/**
 * Whether a position opened on `entryDay` falls due for its scheduled exit at the end of the
 * bar ending at `barEnd` (epoch ms): on session `sessions` at or after one hour before its
 * close, or on any later session (a decision bar that was missing or not checked).
 */
export function scheduledExitDue(entryDay: string, barEnd: number, sessions: number): boolean {
  const day = nyDate(new Date(barEnd - 1).toISOString());
  const n = sessionNumber(entryDay, day);
  if (n > sessions) return true;
  if (n < sessions) return false;
  const session = regularSession(day);
  if (!session) return false;
  return barEnd >= Date.parse(session.close) - HOUR;
}
