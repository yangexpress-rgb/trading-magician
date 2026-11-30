import { MIN_CROSS_SECTION, MIN_OWN_HISTORY, OWN_HISTORY_WINDOW } from './factors';

/**
 * The four standings of pattern discovery, ported unchanged from the miner
 * (`apps/ml-trainer/miner/atoms.py`), which stays the reference definition
 * (standing conditions brief v0.1, ADR 0130, N437). A strategy condition with
 * a standing is the same test the scan verified, not a translation of it.
 *
 * - Values are compared as the miner stores them: float32 (`Math.fround`).
 * - Cross-sectional quintiles, one day: among the known values (at least 50),
 *   a value's rank is the count of values strictly below it, so ties share
 *   the lower rank. Top quintile: rank ÷ count ≥ 0.8; bottom: < 0.2.
 * - Own history: today's value ranked among the previous (up to) 252 known
 *   values, at least 120 of them, today not among them; ties count half.
 *   High: percentile ≥ 0.9; low: ≤ 0.1.
 *
 * The arithmetic is float64 in both languages, operation for operation, so
 * the answers match bit for bit; `standings-parity.fixture.json`, written by
 * the Python, is the evidence.
 */

/** A value as the miner's float32 grid holds it. */
export const asStored = (v: number): number => Math.fround(v);

export type CrossBucket = 'top' | 'bottom';

/** One member's place in a day's cross-section. */
export interface CrossPlace {
  bucket: CrossBucket | null;
  /** Its rank ÷ the day's known count: the share of values strictly below it. */
  fraction: number;
}

/** A day's cross-section: who is in which quintile, and where the quintiles start. */
export interface CrossSection {
  /** Known values that day. */
  known: number;
  /** Per input value: its place, or undefined when unknown or the day is too thin. */
  places: (CrossPlace | undefined)[];
  /** The top quintile starts at this value (inclusive); undefined on a thin day. */
  topFrom?: number | undefined;
  /** The bottom quintile is every value below this one; undefined on a thin day. */
  bottomBelow?: number | undefined;
}

/**
 * One day's cross-section, as the miner's `cross_quintiles`: unknown values
 * (null) are left out of the distribution; with fewer than 50 known values
 * nobody is placed.
 */
export function crossSection(values: readonly (number | null | undefined)[]): CrossSection {
  const places: (CrossPlace | undefined)[] = values.map(() => undefined);
  const known = values
    .map((v, i) =>
      v === null || v === undefined || !Number.isFinite(v) ? null : { i, v: asStored(v) },
    )
    .filter((x): x is { i: number; v: number } => x !== null);
  const n = known.length;
  if (n < MIN_CROSS_SECTION) return { known: n, places };
  const sorted = known.map((x) => x.v).sort((a, b) => a - b);
  let topFrom: number | undefined;
  let bottomBelow: number | undefined;
  for (const v of sorted) {
    const frac = lowerBound(sorted, v) / n;
    if (frac >= 0.8 && topFrom === undefined) topFrom = v;
    if (frac >= 0.2 && bottomBelow === undefined) bottomBelow = v;
  }
  for (const { i, v } of known) {
    const fraction = lowerBound(sorted, v) / n;
    places[i] = { fraction, bucket: fraction >= 0.8 ? 'top' : fraction < 0.2 ? 'bottom' : null };
  }
  return { known: n, places, topFrom, bottomBelow };
}

/**
 * One day's cross-section: each value's quintile, or null (neither, or not
 * ranked). Unknown values (null) are left out of the distribution and get
 * null; with fewer than 50 known values nobody gets a quintile.
 */
export function crossQuintiles(values: readonly (number | null)[]): (CrossBucket | null)[] {
  return crossSection(values).places.map((p) => p?.bucket ?? null);
}

/** How many sorted values are strictly below `v` (numpy's searchsorted, side "left"). */
function lowerBound(sorted: readonly number[], v: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((sorted[mid] as number) < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface OwnStanding {
  /** Today's percentile among the previous known values, ties counting half (0–1). */
  percentile: number;
  /** How many previous known values it was ranked among (120–252). */
  window: number;
  high: boolean;
  low: boolean;
}

/**
 * Today's own standing. `previous` holds the earlier known values, newest
 * first; only the latest 252 count. Undefined (unknown) with fewer than 120.
 */
export function ownStanding(today: number, previous: readonly number[]): OwnStanding | undefined {
  if (!Number.isFinite(today) || previous.length < MIN_OWN_HISTORY) return undefined;
  const v = asStored(today);
  const ref = previous.slice(0, OWN_HISTORY_WINDOW);
  let below = 0;
  let equal = 0;
  for (const x of ref) {
    const s = asStored(x);
    if (s < v) below++;
    else if (s === v) equal++;
  }
  const percentile = (below + 0.5 * equal) / ref.length;
  // As the miner's if/elif: a value can't be both.
  const high = percentile >= 0.9;
  return { percentile, window: ref.length, high, low: !high && percentile <= 0.1 };
}
