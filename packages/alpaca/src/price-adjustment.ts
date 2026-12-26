/**
 * Reading Alpaca's adjustment off its own bars. Between two ex-dates an adjusted price is the raw
 * one times one constant, rounded, so every served price allows a small range for the constant and
 * the constant is where the ranges of a whole stretch overlap.
 */

/** One day's prices of one adjustment. */
export interface PriceDay {
  day: string;
  raw: readonly number[];
  served: readonly number[];
}

export interface Range {
  lo: number;
  hi: number;
}
export interface Overlap extends Range {
  /** How many of the ranges hold at the best point. */
  count: number;
}

const EPS = 1e-12;

/** The constants one served price allows: half a unit of its last decimal either way. */
export function priceRanges(d: PriceDay): Range[] {
  const out: Range[] = [];
  d.raw.forEach((raw, i) => {
    const served = d.served[i] as number;
    if (!(raw > 0) || !(served > 0)) return;
    const half = served >= 10 ? 0.005 : served >= 1 ? 0.0005 : 0.00005;
    out.push({
      lo: ((served - half) / raw) * (1 - EPS),
      hi: ((served + half) / raw) * (1 + EPS),
    });
  });
  return out;
}

/** Where most ranges overlap, widened to where at most `slack` fewer do; within `within` only. */
export function overlap(ranges: readonly Range[], slack: number, within?: Range): Overlap | null {
  const los: number[] = [];
  const his: number[] = [];
  for (const r of ranges) {
    const lo = within ? Math.max(r.lo, within.lo) : r.lo;
    const hi = within ? Math.min(r.hi, within.hi) : r.hi;
    if (lo > hi) continue;
    los.push(lo);
    his.push(hi);
  }
  if (!los.length) return null;
  const a = Float64Array.from(los).sort();
  const b = Float64Array.from(his).sort();
  // The steps of the count along the line: from xs[k] to xs[k + 1] it is counts[k].
  const xs: number[] = [];
  const counts: number[] = [];
  let i = 0;
  let j = 0;
  let n = 0;
  let best = 0;
  let at = 0;
  while (j < b.length) {
    const opens = i < a.length && (a[i] as number) <= (b[j] as number);
    xs.push(opens ? (a[i++] as number) : (b[j++] as number));
    n += opens ? 1 : -1;
    counts.push(n);
    if (n > best) {
      best = n;
      at = counts.length - 1;
    }
  }
  let left = at;
  while (left > 0 && (counts[left - 1] as number) >= best - slack) left -= 1;
  let right = at;
  while (right + 1 < counts.length && (counts[right + 1] as number) >= best - slack) right += 1;
  return {
    lo: xs[left] as number,
    hi: xs[Math.min(right + 1, xs.length - 1)] as number,
    count: best,
  };
}

/** How near to 1 a constant is no adjustment at all: no split or dividend is this small. */
const UNADJUSTED = 1e-9;
/** Days running that must leave a constant before it counts as moved: one bad bar is no event. */
const MOVED_DAYS = 3;

/** Where an adjusted series' constant moves: prices before `day` are multiplied by `ratio`. */
export interface OwnMove {
  day: string;
  ratio: number;
}

/**
 * A former member's own adjustment, by day (pure). Asked for a ticker as of a day, Alpaca gives that
 * company's raw bars, but adjusts them for what the ticker's later owner did too: Paramount's come
 * back a thousand times too high. Those later events multiply every day alike, so they go when the
 * last day is set to 1; what then moves the constant are the company's own splits and dividends.
 */
export function ownAdjustment(days: readonly PriceDay[]): {
  factors: Map<string, number>;
  moves: OwnMove[];
  /** What the last day was multiplied by before it was set to 1. */
  level: number;
} {
  const ranges = days.map((d) => overlap(priceRanges(d), 0));
  const meets = (a: Range | null | undefined, b: Range) => !!a && a.lo <= b.hi && a.hi >= b.lo;
  const stretches: { from: number; at: Range }[] = [];
  let now: Range | null = null;
  for (let k = days.length - 1; k >= 0; k--) {
    const r = ranges[k];
    if (!r) continue;
    if (now && meets(r, now)) now = { lo: Math.max(now.lo, r.lo), hi: Math.min(now.hi, r.hi) };
    else {
      const next = ranges.slice(Math.max(0, k - MOVED_DAYS + 1), k + 1);
      const held: Range | null = now;
      if (held && next.some((x) => meets(x, held))) continue;
      now = { lo: r.lo, hi: r.hi };
      stretches.push({ from: k, at: now });
    }
    (stretches.at(-1) as { at: Range }).at = now;
  }
  // Prices served as they are give ranges around 1; the middle may be off in the last digits.
  const middle = (r: Range) => {
    const at = (r.lo + r.hi) / 2;
    return Math.abs(at - 1) < UNADJUSTED ? 1 : at;
  };
  const last = stretches[0] ? middle(stretches[0].at) : 1;
  const factors = new Map<string, number>();
  const moves: OwnMove[] = [];
  stretches.forEach((s, i) => {
    const factor = middle(s.at) / last;
    const before = stretches[i - 1];
    if (before)
      moves.push({
        day: (days[s.from + 1] as PriceDay).day,
        ratio: middle(s.at) / middle(before.at),
      });
    const until = stretches[i + 1]?.from ?? -1;
    for (let k = s.from; k > until; k--) factors.set((days[k] as PriceDay).day, factor);
  });
  return { factors, moves: moves.reverse(), level: last };
}

/** A price rounded as Alpaca rounds an adjusted one: cents from $10, a digit more below $10 and $1. */
export function asAlpacaRounds(x: number): number {
  const unit = x >= 10 ? 100 : x >= 1 ? 1_000 : 10_000;
  return Math.round(x * unit) / unit;
}
