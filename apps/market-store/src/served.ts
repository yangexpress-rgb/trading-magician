/**
 * An event's factor as Alpaca itself applied it (N838), read off the adjusted daily bars the store
 * keeps as served (`store.bar_1d_adj`). Used only where the store's own arithmetic has no price
 * for an event: a spin-off whose child it holds no bar of, a dividend not below the close before.
 *
 * Between two ex-dates, Alpaca's split-and-dividend price over its split price is one constant.
 * That constant before the ex-date over the one from it on is the factor of the event's dividends
 * and spin-offs together. Served prices are in cents, so one bar tells it only roughly; up to 20
 * sessions a side, four prices each, bring the error far below what a cent is worth.
 */

export interface ServedDay {
  day: string;
  /** Open, high, low, close: raw, Alpaca's split-adjusted, and split-and-dividend. */
  raw: readonly number[];
  split: readonly number[];
  all: readonly number[];
}

/** Sessions read on each side of the ex-date. */
export const SERVED_SESSIONS = 20;
/** The relative error above which the bars say too little (a price of a few cents). */
const MAX_TOLERANCE = 0.005;
/** A cent's rounding: the largest error of one price, and its standard deviation. */
const CENT_MAX = 0.005;
const CENT_SD = 0.01 / Math.sqrt(12);
const SIGMAS = 4;

export type ServedFactor =
  { factor: number; tolerance: number; days: number } | { factor: null; reason: string };

interface Level {
  ratio: number;
  /** One standard deviation of the ratio, relative. */
  sd: number;
  days: number;
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

/**
 * `over / under` for the days next to the ex-date (nearest first), for as long as it stays the
 * same: a day off by more than cents can explain is behind an event the store does not know.
 */
function level(
  days: readonly ServedDay[],
  over: (d: ServedDay) => readonly number[],
  under: (d: ServedDay) => readonly number[],
): Level | null {
  let a = 0;
  let b = 0;
  let prices = 0;
  let used = 0;
  for (const d of days) {
    const x = sum(over(d));
    const y = sum(under(d));
    if (!(x > 0) || !(y > 0)) break;
    const n = over(d).length;
    if (used > 0) {
      const slack = 2 * CENT_MAX * (n / x + n / y);
      if (Math.abs(x / y / (a / b) - 1) > slack) break;
    }
    a += x;
    b += y;
    prices += n;
    used += 1;
  }
  if (used === 0) return null;
  const sd = (CENT_SD * Math.hypot(prices / a, prices / b)) / Math.sqrt(prices);
  return { ratio: a / b, sd, days: used };
}

/**
 * The factor of the dividends and spin-offs of `exDate`. `days` are the sessions around it,
 * ascending; `exDates` every ex-date of the instrument; `splitRatio` the store's own split factor
 * of that day, which Alpaca's bars must agree with for the rest to mean anything.
 */
export function servedFactor(
  days: readonly ServedDay[],
  exDate: string,
  exDates: readonly string[],
  splitRatio: number,
): ServedFactor {
  const previous =
    exDates
      .filter((d) => d < exDate)
      .sort()
      .at(-1) ?? '';
  const next = exDates.filter((d) => d > exDate).sort()[0] ?? '9999-12-31';
  const before = days.filter((d) => d.day < exDate && d.day >= previous).reverse();
  const after = days.filter((d) => d.day >= exDate && d.day < next);
  const near = (list: ServedDay[]) => list.slice(0, SERVED_SESSIONS);
  const all = (d: ServedDay) => d.all;
  const split = (d: ServedDay) => d.split;
  const raw = (d: ServedDay) => d.raw;

  const a = level(near(before), all, split);
  const b = level(near(after), all, split);
  const sa = level(near(before), split, raw);
  const sb = level(near(after), split, raw);
  if (!a || !b || !sa || !sb)
    return { factor: null, reason: 'the store holds no adjusted bars of Alpaca’s on both sides' };
  const splitTolerance = SIGMAS * Math.hypot(sa.sd, sb.sd);
  if (Math.abs(sa.ratio / sb.ratio / splitRatio - 1) > Math.max(splitTolerance, 1e-4))
    return { factor: null, reason: 'Alpaca’s split-adjusted bars use another split ratio' };
  const tolerance = SIGMAS * Math.hypot(a.sd, b.sd);
  if (tolerance > MAX_TOLERANCE)
    return { factor: null, reason: 'Alpaca’s adjusted prices are too small to tell' };
  return { factor: a.ratio / b.ratio, tolerance, days: a.days + b.days };
}
