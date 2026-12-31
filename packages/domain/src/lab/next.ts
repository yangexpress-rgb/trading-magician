/**
 * The shared "what happened next" table of "After an event I choose" (design v3 §6, N969).
 *
 * One row per instrument and bar: what its price did after that bar, measured from the next
 * bar's open, the price a buy decided on the bar's close gets. Every event run reads these rows
 * for its paths (sections A to C) instead of working them out again, and the basket table holds
 * the members' average per bar.
 *
 * - Moves after 1, 2, 3, 5, 10 and 20 bars: the close k bars on (the entry bar is bar 1) against
 *   the entry open.
 * - Largest rise and fall within 10 and 20 bars: the highest high and the lowest low of those
 *   bars against the entry open.
 * - Bars until ±2, 3, 5 and 10% were first reached: the first bar whose high (low) reached the
 *   level, counted from the entry bar as 1; null when it was not reached within 20 bars.
 *
 * Every row carries the day its window ends, the 20th bar's day: a search run reads only rows
 * whose window ends inside the search period, so no price after the period reaches it. A bar
 * has no row while its 20 bars aren't all in, when a long gap falls inside the window, or when
 * a price it needs is missing.
 */

export const LAB_NEXT_MOVES = [1, 2, 3, 5, 10, 20] as const;
export const LAB_NEXT_REACH = [10, 20] as const;
export const LAB_NEXT_LEVELS = [2, 3, 5, 10] as const;
/** The longest window: a row is written only when this many bars after the entry are in. */
export const LAB_NEXT_BARS = 20;
/** The table's own version: a change to the measures builds every row again. */
export const LAB_NEXT_VERSION = 1;

/** The measures of a row, in the table's column order. */
export const LAB_NEXT_COLUMNS = [
  ...LAB_NEXT_MOVES.map((k) => `m${k}`),
  ...LAB_NEXT_REACH.flatMap((k) => [`up${k}`, `dn${k}`]),
  ...LAB_NEXT_LEVELS.flatMap((x) => [`tu${x}`, `td${x}`]),
] as const;
export type LabNextColumn = (typeof LAB_NEXT_COLUMNS)[number];

/** The moves and reaches are fractions (0.03 = 3%); the bars until are whole bars or null. */
export const LAB_NEXT_BAR_COLUMNS: ReadonlySet<string> = new Set(
  LAB_NEXT_LEVELS.flatMap((x) => [`tu${x}`, `td${x}`]),
);

export interface LabNextSeries {
  open: ArrayLike<number>;
  high: ArrayLike<number>;
  low: ArrayLike<number>;
  close: ArrayLike<number>;
  /** `longGapsAhead` of the bars' days (daily bars): no window crosses a long gap. */
  gaps?: ArrayLike<number>;
}

export interface LabNextRow {
  /** Index of the bar the row is for (the event bar). */
  index: number;
  /** Index of the window's last bar: its day is the row's window end. */
  endIndex: number;
  values: (number | null)[];
}

const ok = (x: number | undefined): x is number => x !== undefined && Number.isFinite(x) && x > 0;

/** The row for bar `t`, or null when it can't be written (see the module's note). */
export function labNextRow(s: LabNextSeries, t: number): LabNextRow | null {
  const n = s.close.length;
  const entry = t + 1;
  const end = t + LAB_NEXT_BARS;
  if (t < 0 || end >= n) return null;
  if (s.gaps && (s.gaps[t] ?? n) < end) return null;
  const e = s.open[entry];
  if (!ok(e)) return null;
  const moves: number[] = [];
  const up: number[] = [];
  const dn: number[] = [];
  const tu = new Array<number | null>(LAB_NEXT_LEVELS.length).fill(null);
  const td = new Array<number | null>(LAB_NEXT_LEVELS.length).fill(null);
  let hi = -Infinity;
  let lo = Infinity;
  for (let k = 1; k <= LAB_NEXT_BARS; k++) {
    const i = t + k;
    const c = s.close[i];
    const h = s.high[i];
    const l = s.low[i];
    if (!ok(c) || !ok(h) || !ok(l)) return null;
    hi = Math.max(hi, h);
    lo = Math.min(lo, l);
    for (let j = 0; j < LAB_NEXT_LEVELS.length; j++) {
      const x = (LAB_NEXT_LEVELS[j] as number) / 100;
      if (tu[j] === null && h >= e * (1 + x)) tu[j] = k;
      if (td[j] === null && l <= e * (1 - x)) td[j] = k;
    }
    if ((LAB_NEXT_MOVES as readonly number[]).includes(k)) moves.push(c / e - 1);
    if ((LAB_NEXT_REACH as readonly number[]).includes(k)) {
      up.push(hi / e - 1);
      dn.push(lo / e - 1);
    }
  }
  const values: (number | null)[] = [...moves];
  for (let j = 0; j < LAB_NEXT_REACH.length; j++) values.push(up[j] as number, dn[j] as number);
  for (let j = 0; j < LAB_NEXT_LEVELS.length; j++)
    values.push(tu[j] as number | null, td[j] as number | null);
  return { index: t, endIndex: end, values };
}

/** Every row a series has. */
export function labNextRows(s: LabNextSeries): LabNextRow[] {
  const out: LabNextRow[] = [];
  for (let t = 0; t + LAB_NEXT_BARS < s.close.length; t++) {
    const row = labNextRow(s, t);
    if (row) out.push(row);
  }
  return out;
}
