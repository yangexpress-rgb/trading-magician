import { isTradingDay } from '../market/calendar';
import type { LabBarSeries } from './library';

/**
 * Point-in-time and data checks of the Pattern Lab's data lake (requirements
 * v0.1 §3 D1, N741, ADR 0205). The host runs them on every pass over a sample
 * and reports them with its status; the pure parts live here.
 */

/** Two values agree when both are unknown, or within a relative tolerance. */
export function sameValue(a: number, b: number, tolerance = 1e-9): boolean {
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.isNaN(a) && Number.isNaN(b);
  const scale = Math.max(1, Math.abs(a), Math.abs(b));
  return Math.abs(a - b) <= tolerance * scale;
}

/** Positions where two rows of feature values disagree. */
export function rowDifferences(
  stored: readonly number[],
  recomputed: readonly number[],
  tolerance = 1e-6,
): number[] {
  const out: number[] = [];
  const len = Math.max(stored.length, recomputed.length);
  for (let i = 0; i < len; i++)
    if (!sameValue(stored[i] ?? NaN, recomputed[i] ?? NaN, tolerance)) out.push(i);
  return out;
}

export interface BarProblems {
  /** Bars dated on a day the NYSE was closed. */
  offSession: string[];
  /** The same day twice, or days out of order. */
  disorder: string[];
  /** Low above open/close, high below them, a non-positive price or negative volume. */
  impossible: string[];
  /** Bars dated after the last closed session. */
  future: string[];
}

/** What is wrong with a daily series (empty lists when nothing is). */
export function dailyBarProblems(s: LabBarSeries, lastClosedDay: string): BarProblems {
  const out: BarProblems = { offSession: [], disorder: [], impossible: [], future: [] };
  for (let i = 0; i < s.days.length; i++) {
    const d = s.days[i] as string;
    if (!isTradingDay(d)) out.offSession.push(d);
    if (i > 0 && d <= (s.days[i - 1] as string)) out.disorder.push(d);
    if (d > lastClosedDay) out.future.push(d);
    const o = s.open[i] as number;
    const h = s.high[i] as number;
    const l = s.low[i] as number;
    const c = s.close[i] as number;
    const v = s.volume[i] as number;
    const eps = 1e-9 * Math.max(1, h);
    if (
      !(l > 0) ||
      l > o + eps ||
      l > c + eps ||
      h < o - eps ||
      h < c - eps ||
      v < 0 ||
      Number.isNaN(v)
    )
      out.impossible.push(d);
  }
  return out;
}

/**
 * Trading days inside `[from, to]` that a series is missing, for a member
 * that should have a bar every session it was in the index.
 */
export function missingSessions(
  days: ReadonlySet<string>,
  sessions: readonly string[],
  from: string,
  to: string,
): string[] {
  return sessions.filter((d) => d >= from && d <= to && !days.has(d));
}

/**
 * Whether the adjusted closes the host already holds still match a fresh
 * download on the days both have. A dividend or split re-bases the whole
 * adjusted history; then the stored bars are replaced, not appended to (the
 * features already stored stay right: they are ratios of bars before the
 * re-basing, which scale together).
 */
export function sameBasis(
  stored: ReadonlyMap<string, number>,
  fresh: readonly { day: string; close: number }[],
  tolerance = 1e-6,
): boolean {
  for (const b of fresh) {
    const old = stored.get(b.day);
    if (old !== undefined && !sameValue(old, b.close, tolerance)) return false;
  }
  return true;
}
