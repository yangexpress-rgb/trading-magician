/**
 * Geometry and words for the Performance charts (N521): a series by session
 * date with dated ticks, a dashed reference line, and the end figure in
 * dollars and percent.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export interface DateTick {
  /** Index of the session in the series. */
  index: number;
  /** Where it sits across the plot, 0 to 1. */
  at: number;
  label: string;
}

/**
 * Up to `max` evenly spread ticks over the session dates (YYYY-MM-DD). Each
 * label is the day; the month is written only where it changes from the tick
 * before, and the year only where that changes ("Nov 5, 2026", "12", "Dec 1").
 */
export function dateTicks(dates: readonly string[], max = 7): DateTick[] {
  const n = dates.length;
  if (n === 0) return [];
  const count = Math.min(n, Math.max(2, max));
  const picks: number[] = [];
  for (let k = 0; k < count; k += 1) {
    const i = count === 1 ? 0 : Math.round((k * (n - 1)) / (count - 1));
    if (picks.at(-1) !== i) picks.push(i);
  }
  let lastMonth = '';
  let lastYear = '';
  return picks.map((i) => {
    const [y = '', m = '', d = ''] = (dates[i] ?? '').split('-');
    const day = String(Number(d));
    const month = MONTHS[Number(m) - 1] ?? m;
    let label = day;
    if (`${y}-${m}` !== lastMonth) label = `${month} ${day}`;
    if (y !== lastYear) label = `${month} ${day}, ${y}`;
    lastMonth = `${y}-${m}`;
    lastYear = y;
    return { index: i, at: n === 1 ? 0.5 : i / (n - 1), label };
  });
}

export interface ChartScale {
  lo: number;
  hi: number;
  /** SVG y for a value, the plot `height` tall. */
  y: (v: number) => number;
  /** SVG x for a session index, the plot `width` wide. */
  x: (i: number) => number;
}

/** One scale for the series and its reference line, with a little room above and below. */
export function chartScale(
  values: readonly number[],
  reference: readonly number[],
  width: number,
  height: number,
): ChartScale {
  const all = [...values, ...reference].filter((v) => Number.isFinite(v));
  let lo = all.length ? Math.min(...all) : 0;
  let hi = all.length ? Math.max(...all) : 0;
  if (lo === hi) {
    lo -= 1;
    hi += 1;
  }
  const pad = (hi - lo) * 0.08;
  lo -= pad;
  hi += pad;
  const n = Math.max(values.length, reference.length);
  return {
    lo,
    hi,
    y: (v) => height - ((v - lo) / (hi - lo)) * height,
    x: (i) => (n > 1 ? (i * width) / (n - 1) : width / 2),
  };
}

/** An SVG path through the values at the scale's positions. */
export function pathOf(values: readonly number[], scale: ChartScale): string {
  return values
    .map((v, i) => `${i === 0 ? 'M' : 'L'}${scale.x(i).toFixed(1)} ${scale.y(v).toFixed(1)}`)
    .join(' ');
}

/** Change as a % of a base, to two places; null when the base is not above zero. */
export function pctOf(change: number, base: number): number | null {
  if (!(base > 0)) return null;
  return Math.round((change / base) * 10000) / 100;
}
