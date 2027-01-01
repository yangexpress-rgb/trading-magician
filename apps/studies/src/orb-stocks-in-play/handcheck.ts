import { rng } from '../intraday-momentum/stats';
import { ORB } from './definitions';
import type { Record } from './features';
import type { Sample } from './data';

/**
 * The hand check, done by a second piece of code written apart from trade.ts (prices may not be
 * shown to an AI tool, N964, so no one reads the minutes on screen): each sampled day's trade is
 * worked out again minute by minute and set beside the stored record. Only counts come out.
 */

interface Again {
  side: number;
  entry: number | null;
  exitCautious: number | null;
  exitOther: number | null;
}

export function again(s: Sample): Again {
  const rows = [...s.minutes].sort((a, b) => a[0] - b[0]);
  if (rows[0]?.[0] !== 0) return { side: 0, entry: null, exitCautious: null, exitOther: null };
  let hi = -Infinity;
  let lo = Infinity;
  let firstOpen = NaN;
  let lastClose = NaN;
  for (const [t, o, h, l, c] of rows) {
    if (t >= ORB.orMinutes) break;
    if (t === 0) firstOpen = o;
    hi = h > hi ? h : hi;
    lo = l < lo ? l : lo;
    lastClose = c;
  }
  const side = lastClose > firstOpen ? 1 : lastClose < firstOpen ? -1 : 0;
  if (side === 0 || s.atr === null)
    return { side, entry: null, exitCautious: null, exitOther: null };
  let entry: number | null = null;
  let stop = NaN;
  let exitOther: number | null = null;
  let exitCautious: number | null = null;
  let last = NaN;
  for (const [t, o, h, l, c] of rows) {
    if (t < ORB.orMinutes || t >= s.length) continue;
    last = c;
    if (entry === null) {
      const reached = side === 1 ? h >= hi : l <= lo;
      if (!reached) continue;
      entry = side === 1 ? Math.max(hi, o) : Math.min(lo, o);
      stop = side === 1 ? entry - ORB.stopAtr * s.atr : entry + ORB.stopAtr * s.atr;
      if (side === 1 ? l <= stop : h >= stop) exitCautious = stop;
      continue;
    }
    if (exitOther === null) {
      if (side === 1 && o <= stop) exitOther = o;
      else if (side === -1 && o >= stop) exitOther = o;
      else if (side === 1 && l <= stop) exitOther = stop;
      else if (side === -1 && h >= stop) exitOther = stop;
    }
  }
  if (entry === null) return { side, entry: null, exitCautious: null, exitOther: null };
  exitOther ??= last;
  exitCautious ??= exitOther;
  return { side, entry, exitCautious, exitOther };
}

const close = (a: number | null, b: number | null) =>
  a === null || b === null ? a === b : Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a));

export interface HandCheck {
  samples: number;
  agree: number;
  /** The five drawn at random, by their number in the sample list, and whether each agrees. */
  drawn: { n: number; agrees: boolean }[];
  passes: boolean;
}

export function handCheck(
  samples: readonly Sample[],
  days: ReadonlyMap<string, readonly Record[]>,
): HandCheck {
  const agrees = samples.map((s) => {
    const r = (days.get(s.date) ?? []).find((x) => x.symbol === s.symbol);
    if (!r) return false;
    const a = again(s);
    return (
      a.side === r.side &&
      close(a.entry, r.trade?.entry ?? null) &&
      close(a.exitCautious, r.trade?.exit.cautious ?? null) &&
      close(a.exitOther, r.trade?.exit.other ?? null)
    );
  });
  const rand = rng(ORB.control.seed + 7);
  const drawn = Array.from({ length: Math.min(ORB.handCheck, samples.length) }, () => {
    const n = Math.floor(rand() * samples.length);
    return { n, agrees: agrees[n] as boolean };
  });
  const agree = agrees.filter(Boolean).length;
  return {
    samples: samples.length,
    agree,
    drawn,
    passes: samples.length > 0 && agree === samples.length,
  };
}
