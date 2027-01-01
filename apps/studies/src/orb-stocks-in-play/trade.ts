import type { Minute } from '../intraday-momentum/days';

/**
 * One name's day as the rules read it (pure): the opening range, its side, and the trade on that
 * side, under the cautious reading of a stop in the entry minute and under the other one.
 */

export interface Bar5 {
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** The first `n` minutes joined; null without the open's own minute (t = 0). */
export function openingRange(minutes: readonly Minute[], n: number): Bar5 | null {
  const first = minutes.filter((m) => m.t >= 0 && m.t < n).sort((a, b) => a.t - b.t);
  if (first[0]?.t !== 0) return null;
  let h = -Infinity;
  let l = Infinity;
  let v = 0;
  for (const m of first) {
    h = Math.max(h, m.h);
    l = Math.min(l, m.l);
    v += m.v;
  }
  return { o: first[0].o, h, l, c: (first.at(-1) as Minute).c, v };
}

/** Long after a rising range, short after a falling one, nothing after a doji. */
export const sideOf = (or: Bar5): 1 | -1 | 0 => (or.c > or.o ? 1 : or.c < or.o ? -1 : 0);

export interface Trade {
  side: 1 | -1;
  /** Minute of the entry, from the open. */
  entryT: number;
  entry: number;
  stop: number;
  /** The entry minute also reached the stop. */
  sameMinute: boolean;
  /** Stopped out (cautious: the entry minute counts; other: checked from the next minute). */
  stopped: { cautious: boolean; other: boolean };
  exit: { cautious: number; other: number };
  /** Return before costs, on the side traded, as a fraction. */
  gross: { cautious: number; other: number };
}

/**
 * The stop order at the range's high (long) or low (short), live from minute `n` to the close;
 * filled at the level, or at the minute's open if it opened past it. The stop is `stopDist` from
 * the entry, filled at the stop or at a minute's open past it. Exit at the last minute's close.
 * Null when the level is never reached.
 */
export function tradeOf(
  minutes: readonly Minute[],
  length: number,
  or: Bar5,
  side: 1 | -1,
  stopDist: number,
  n: number,
): Trade | null {
  const day = minutes.filter((m) => m.t >= n && m.t < length).sort((a, b) => a.t - b.t);
  const level = side > 0 ? or.h : or.l;
  const at = day.findIndex((m) => (side > 0 ? m.h >= level : m.l <= level));
  if (at < 0) return null;
  const m0 = day[at] as Minute;
  const entry = side > 0 ? Math.max(level, m0.o) : Math.min(level, m0.o);
  const stop = entry - side * stopDist;
  const sameMinute = side > 0 ? m0.l <= stop : m0.h >= stop;
  const close = (day.at(-1) as Minute).c;
  const after = (): { stopped: boolean; exit: number } => {
    for (let i = at + 1; i < day.length; i++) {
      const m = day[i] as Minute;
      if (side > 0 ? m.o <= stop : m.o >= stop) return { stopped: true, exit: m.o };
      if (side > 0 ? m.l <= stop : m.h >= stop) return { stopped: true, exit: stop };
    }
    return { stopped: false, exit: close };
  };
  const other = after();
  const cautious = sameMinute ? { stopped: true, exit: stop } : other;
  const g = (exit: number) => side * (exit / entry - 1);
  return {
    side,
    entryT: m0.t,
    entry,
    stop,
    sameMinute,
    stopped: { cautious: cautious.stopped, other: other.stopped },
    exit: { cautious: cautious.exit, other: other.exit },
    gross: { cautious: g(cautious.exit), other: g(other.exit) },
  };
}
