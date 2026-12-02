import { addDays, fngRatingOf, isTradingDay, nyDate, type FngRating } from '@tm/domain';
import type { Bar } from './research-text';

/**
 * The Sentiment tab's mood chart (brief v0.2, N505): SPY and QQQ as % change,
 * CNN's Fear & Greed as a stepped line and background zones, and the VIX in a
 * bottom band, one point per NYSE trading day. Everything here is pure so the
 * scaling rules can be tested without a browser.
 */

export const MOOD_RANGES = [
  { id: '3m', label: '3M', days: 92 },
  { id: '6m', label: '6M', days: 183 },
  { id: '1y', label: '1Y', days: 366 },
  { id: '2y', label: '2Y', days: 731 },
  { id: '5y', label: '5Y', days: 1827 },
] as const;
export type MoodRange = (typeof MOOD_RANGES)[number]['id'];
export const DEFAULT_MOOD_RANGE: MoodRange = '1y';

export interface PricePoint {
  /** Dividend-adjusted close: what the % line uses. */
  adj: number;
  /** Split-adjusted close: the level the readout shows, as quoted that day. */
  level: number | null;
}

export interface MoodDay {
  date: string;
  spy: PricePoint | null;
  qqq: PricePoint | null;
  vix: number | null;
  fng: number | null;
}

/** A series' closes by New York trading date. Daily bars start at the session open. */
export function closesByDate(bars: readonly Bar[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const b of bars) out.set(nyDate(new Date(b.t)), b.close);
  return out;
}

const price = (adj: Map<string, number>, raw: Map<string, number>, d: string) => {
  const a = adj.get(d);
  return a === undefined ? null : { adj: a, level: raw.get(d) ?? null };
};

/**
 * Every NYSE trading day on which any series has a value, oldest first (§3):
 * no day is invented and nothing is carried forward; a series missing a day
 * has null there.
 */
export function moodDays(input: {
  spyAdj: readonly Bar[];
  spyRaw: readonly Bar[];
  qqqAdj: readonly Bar[];
  qqqRaw: readonly Bar[];
  vix: readonly Bar[];
  fng: readonly (readonly [string, number])[];
}): MoodDay[] {
  const spyA = closesByDate(input.spyAdj);
  const spyR = closesByDate(input.spyRaw);
  const qqqA = closesByDate(input.qqqAdj);
  const qqqR = closesByDate(input.qqqRaw);
  const vix = closesByDate(input.vix);
  const fng = new Map(input.fng.map(([d, v]) => [d, v]));
  const dates = new Set<string>([...spyA.keys(), ...qqqA.keys(), ...vix.keys(), ...fng.keys()]);
  return [...dates]
    .filter(isTradingDay)
    .sort()
    .map((date) => ({
      date,
      spy: price(spyA, spyR, date),
      qqq: price(qqqA, qqqR, date),
      vix: vix.get(date) ?? null,
      fng: fng.get(date) ?? null,
    }));
}

/**
 * The days a range shows, ending on the newest day. The window never starts
 * before the first stored F&G day, so every range means the same thing for
 * all four series (F&G history is about five years).
 */
export function moodWindow(days: readonly MoodDay[], range: MoodRange): MoodDay[] {
  const last = days.at(-1)?.date;
  if (!last) return [];
  const span = MOOD_RANGES.find((r) => r.id === range)?.days ?? 366;
  const firstFng = days.find((d) => d.fng !== null)?.date;
  let from = addDays(last, -span);
  if (firstFng && firstFng > from) from = firstFng;
  return days.filter((d) => d.date >= from);
}

export interface Rebased {
  /** Index of the first day both price lines share, the 0% day; null without one. */
  baseIndex: number | null;
  spy: (number | null)[];
  qqq: (number | null)[];
}

/**
 * Both price lines as % change from the first day in view on which both have
 * a dividend-adjusted close (§1), so they start together at 0.0%.
 */
export function rebase(days: readonly MoodDay[]): Rebased {
  const i = days.findIndex((d) => d.spy && d.qqq);
  if (i < 0) return { baseIndex: null, spy: days.map(() => null), qqq: days.map(() => null) };
  const base = days[i] as MoodDay;
  const pct = (p: PricePoint | null, b: number) => (p ? (p.adj / b - 1) * 100 : null);
  return {
    baseIndex: i,
    spy: days.map((d, k) => (k < i ? null : pct(d.spy, (base.spy as PricePoint).adj))),
    qqq: days.map((d, k) => (k < i ? null : pct(d.qqq, (base.qqq as PricePoint).adj))),
  };
}

/** The VIX band's scale (§1): at least 10 to 40, widened to the window's own range. */
export function vixScale(values: readonly (number | null)[]): { lo: number; hi: number } {
  const v = values.filter((x): x is number => x !== null);
  const lo = Math.min(10, ...v.map((x) => Math.floor(x)));
  const hi = Math.max(40, ...v.map((x) => Math.ceil(x)));
  return { lo, hi };
}

/**
 * F&G zones low to high (brief §1): fear in orange-reds, greed in greens,
 * neutral clear, at low opacity. Fear uses the theme's orange, not the VIX's
 * red, so a fearful day under a high VIX still reads as two things.
 */
export const FNG_ZONES: readonly {
  rating: FngRating;
  label: string;
  color: string | null;
  opacity: number;
}[] = [
  { rating: 'extreme fear', label: 'Extreme fear', color: 'var(--tm-series-2)', opacity: 0.22 },
  { rating: 'fear', label: 'Fear', color: 'var(--tm-series-2)', opacity: 0.1 },
  { rating: 'neutral', label: 'Neutral', color: null, opacity: 0 },
  { rating: 'greed', label: 'Greed', color: 'var(--tm-ok)', opacity: 0.1 },
  { rating: 'extreme greed', label: 'Extreme greed', color: 'var(--tm-ok)', opacity: 0.22 },
];

export interface ZoneRun {
  /** First and last day index the run covers. */
  from: number;
  to: number;
  rating: FngRating;
}

/**
 * Runs of consecutive days in the same F&G zone, for the background strips.
 * A day without a value ends the run and is left unshaded (no forward fill).
 */
export function zoneRuns(days: readonly MoodDay[]): ZoneRun[] {
  const runs: ZoneRun[] = [];
  for (const [i, d] of days.entries()) {
    if (d.fng === null) continue;
    const rating = fngRatingOf(d.fng);
    const prev = runs.at(-1);
    if (prev && prev.to === i - 1 && prev.rating === rating) prev.to = i;
    else runs.push({ from: i, to: i, rating });
  }
  return runs;
}

/**
 * The stepped F&G line: each day's reading holds flat across its own slot and
 * steps at the boundary to the next day; a day without a value breaks it.
 */
export function steppedPath(
  values: readonly (number | null)[],
  x: (i: number) => number,
  slot: number,
  y: (v: number) => number,
): string {
  let d = '';
  let pen = false;
  for (const [i, v] of values.entries()) {
    if (v === null) {
      pen = false;
      continue;
    }
    const left = x(i) - slot / 2;
    const right = x(i) + slot / 2;
    d += pen ? `V${y(v).toFixed(1)}` : `M${left.toFixed(1)},${y(v).toFixed(1)}`;
    d += `H${right.toFixed(1)}`;
    pen = true;
  }
  return d;
}

/** Filled areas from each value down to `base`, one per unbroken run of days. */
export function areaPaths(
  values: readonly (number | null)[],
  x: (i: number) => number,
  y: (v: number) => number,
  base: number,
): string[] {
  const out: string[] = [];
  let run: [number, number][] = [];
  const close = () => {
    if (run.length === 0) return;
    const first = run[0] as [number, number];
    const last = run.at(-1) as [number, number];
    const line = run.map(([px, py], k) => `${k ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`);
    out.push(
      `${line.join('')}L${last[0].toFixed(1)},${base.toFixed(1)}L${first[0].toFixed(1)},${base.toFixed(1)}Z`,
    );
    run = [];
  };
  for (const [i, v] of values.entries()) {
    if (v === null) close();
    else run.push([x(i), y(v)]);
  }
  close();
  return out;
}

/** Legend toggles; all shown by default (§2). */
export const MOOD_SERIES = ['spy', 'qqq', 'fngLine', 'fngShade', 'vix'] as const;
export type MoodSeries = (typeof MOOD_SERIES)[number];

/** Hidden series as stored per browser (the app's convention for view choices). */
export function parseHidden(raw: string | null): Set<MoodSeries> {
  const out = new Set<MoodSeries>();
  for (const s of (raw ?? '').split(','))
    if ((MOOD_SERIES as readonly string[]).includes(s)) out.add(s as MoodSeries);
  return out;
}
