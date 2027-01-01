import { regularSession } from '@tm/domain';

/**
 * A fund's sessions as the study reads them (pure): each regular session's 1-minute bars as
 * minutes from the open, the official open and close (the daily bar's, the auctions'), and the
 * previous session's close, all on the same dividend-adjusted basis.
 */

/** One minute bar: `t` is the minute it starts, counted from the open (0 = 9:30 to 9:31). */
export interface Minute {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface Day {
  date: string;
  /** The session's length in minutes: 390, or 210 on a half day. */
  length: number;
  minutes: Minute[];
  open: number;
  close: number;
  prevClose: number | null;
}

/** A daily bar as the snapshot keeps it: [day, open, high, low, close]. */
export type DailyRow = [string, number, number, number, number];

/**
 * The sessions of one fund: every daily bar with its minutes. A day without minutes is left
 * out and counted; minutes outside the regular session are dropped.
 */
export function buildDays(
  daily: readonly DailyRow[],
  minutes: ReadonlyMap<string, Minute[]>,
): { days: Map<string, Day>; noMinutes: string[] } {
  const days = new Map<string, Day>();
  const noMinutes: string[] = [];
  let prev: number | null = null;
  for (const [date, open, , , close] of daily) {
    const session = regularSession(date);
    const before = prev;
    prev = close;
    if (!session) continue;
    const length = Math.round((Date.parse(session.close) - Date.parse(session.open)) / 60_000);
    const mine = (minutes.get(date) ?? []).filter((m) => m.t >= 0 && m.t < length);
    if (mine.length === 0) {
      noMinutes.push(date);
      continue;
    }
    mine.sort((a, b) => a.t - b.t);
    days.set(date, { date, length, minutes: mine, open, close, prevClose: before });
  }
  return { days, noMinutes };
}

/** Minutes from the open of the bar starting at `start` on `date` (pure). */
export function minuteOf(date: string, start: string): number | undefined {
  const session = regularSession(date);
  if (!session) return undefined;
  return Math.round((Date.parse(start) - Date.parse(session.open)) / 60_000);
}

/**
 * The price at each minute mark of the session: index j is the price j minutes after the open
 * (the close of the bar that ends then); 0 is the official open. A minute without a trade carries
 * the last price (pure).
 */
export function pricePath(day: Day): Float64Array {
  const path = new Float64Array(day.length + 1);
  path[0] = day.open;
  let i = 0;
  let last = day.open;
  for (let j = 1; j <= day.length; j++) {
    while (i < day.minutes.length && (day.minutes[i] as Minute).t <= j - 1) {
      last = (day.minutes[i] as Minute).c;
      i++;
    }
    path[j] = last;
  }
  return path;
}

/** The last bar that ends at or before minute mark `j` (its start < j), if any (pure). */
export function lastBefore(day: Day, j: number): Minute | undefined {
  let out: Minute | undefined;
  for (const m of day.minutes) {
    if (m.t < j) out = m;
    else break;
  }
  return out;
}

/** The first bar that starts at or after minute mark `j`, if any (pure). */
export function firstFrom(day: Day, j: number): Minute | undefined {
  return day.minutes.find((m) => m.t >= j);
}
