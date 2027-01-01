/**
 * What happened after the events (design v3 §4 and §5, step 2, N970): pure, so it is tested alone.
 *
 * Every figure is the move over the window: from the next bar's open (the entry) to the close of
 * the window's last bar, the same as the "what happened next" tables' moves. Costs cancel in a
 * difference, so the verdict is judged without them; the average trade after costs is a line of
 * its own.
 *
 * Two scorers:
 * - **Each stock watched on itself**: today's engine's way, the events' move against the average
 *   stock on the same day, as one basket a day over every session (0 on days without events),
 *   its t value allowing for overlapping windows; second yardstick, the average of the stocks in
 *   the same tenth of their own 20-bar volatility on the same day; a month-block t beside it.
 * - **A named instrument, another named instrument, or the basket of every stock**: a time
 *   series, separate events the unit. First yardstick: every other bar of the watched series.
 *   Second, matched: for each event, bars of the same year that are neither event bars nor inside
 *   an event's window, in the same VIX third, the 5 nearest by 20-bar volatility; without one,
 *   the neighbouring years; then the event is left out. Over 20% left out: "can't be judged".
 *
 * Control, a time series: the events moved to other days of the same year in the same VIX third,
 * kept a window apart, 1,000 times. A yardstick passes when its figure is above the shuffled
 * copies' 95th percentile. To hold up, the event must pass both.
 *
 * Control, each stock (scorer v2, N990): each event keeps its day and moves to another member
 * stock that day, without replacement within the day (any member for the first yardstick, one in
 * the same tenth of volatility for the second), 1,000 times; and beside it a test with no shuffle,
 * the per-event t against a one-sided 5% t bar. A yardstick passes only when both do, weighted by
 * event; a run whose per-event and per-day differences disagree in sign never holds up. Scorer v1
 * moved each event to other days of its own stock, which is not centred at zero for events built
 * from the stock's own past returns (runs 45 to 53).
 *
 * Side (discovery value v2 B2, N980): a fall passes a yardstick when its figure is below the
 * shuffled copies' 5th percentile and below zero; "either" holds up on whichever side passes both
 * yardsticks, and its control's pass rate is the share of shuffled copies that pass either side
 * (so it counts as 2 tries). A run before N980 is a rise.
 */
import {
  LAB_EACH_SCORER_VERSION,
  type LabEventScreen,
  type LabEventSide,
  type LabEventYardstick,
} from '@tm/domain';

export const LAB_EVENT_SHUFFLES = 1_000;
export const LAB_EVENT_MATCHES = 5;
export const LAB_EVENT_UNMATCHED_MAX = 0.2;
export const LAB_EVENT_VOL_BARS = 20;
export const LAB_EVENT_HORIZONS = [1, 2, 3, 5, 10, 20] as const;
export const LAB_EVENT_LEVELS = [2, 3, 5, 10] as const;
/** Bars of a path kept for the chart (the spike's limit). */
const PATH_MAX = 60;

/** The control's bars on both sides and its pass rate for the side tested (N980). */
function sideControl(
  c1: number[],
  c2: number[],
  side: LabEventSide,
  crit1 = -Infinity,
  crit2 = -Infinity,
) {
  const bar1 = percentile(c1, 95);
  const bar2 = percentile(c2, 95);
  const low1 = percentile(c1, 5);
  const low2 = percentile(c2, 5);
  // "Promising" (N983) reads the 80th and 20th percentiles; never part of the verdict.
  const hi1 = percentile(c1, 80);
  const hi2 = percentile(c2, 80);
  const lo1 = percentile(c1, 20);
  const lo2 = percentile(c2, 20);
  // Scorer v2 (N990): a shuffled copy passes only where it would pass the no-shuffle test too.
  const rise = (x: number, y: number) => x > bar1 && y > bar2 && x > crit1 && y > crit2;
  const fall = (x: number, y: number) => x < low1 && y < low2 && x < -crit1 && y < -crit2;
  const passes = (x: number, y: number) =>
    side === 'rise' ? rise(x, y) : side === 'fall' ? fall(x, y) : rise(x, y) || fall(x, y);
  const passRate = c1.length
    ? c1.filter((x, i) => passes(x, c2[i] as number)).length / c1.length
    : NaN;
  return { bar1, bar2, low1, low2, hi1, hi2, lo1, lo2, passRate };
}

/**
 * The smallest difference a yardstick could have confirmed on each side (N983): the figure's bar
 * (never past zero), in the difference's own units. Where the figure is a t value, its standard
 * error (difference / t) turns the bar into a difference.
 */
function reachFields(
  diff: number,
  stat: number,
  bar: number,
  low: number,
  hi: number,
  lo: number,
  isT: boolean,
) {
  const unit = isT ? Math.abs(diff / stat) : 1;
  const ok = finite(unit) && unit > 0;
  return {
    bar80: fin(hi),
    bar20: fin(lo),
    smallest: {
      rise: ok && finite(bar) ? fin(Math.max(bar, 0) * unit) : null,
      fall: ok && finite(low) ? fin(Math.min(low, 0) * unit) : null,
    },
  };
}

/** A fall passes a yardstick below the 5th percentile and below zero. */
const fallPass = (stat: number, low: number) =>
  Number.isFinite(stat) && Number.isFinite(low) && stat < low && stat < 0;

/** The side both yardsticks passed on, within the side tested. */
function heldAs(
  side: LabEventSide,
  [a, b]: LabEventYardstick[],
): LabEventScreen['heldAs'] | undefined {
  if (!a || !b) return undefined;
  if (side !== 'fall' && a.pass && b.pass) return 'rise';
  if (side !== 'rise' && a.passFall && b.passFall) return 'fall';
  return undefined;
}

/** The side fields a screen carries (N980). */
function sideFields(
  side: LabEventSide,
  yardsticks: LabEventYardstick[],
): { side: LabEventSide; tries: number; heldAs?: 'rise' | 'fall' } {
  const held = heldAs(side, yardsticks);
  return { side, tries: side === 'either' ? 2 : 1, ...(held ? { heldAs: held } : {}) };
}

/** A watched series' figures for every bar it has a full window on (NaN where it has none). */
export interface LabWatchedFigures {
  /** Move over the window (before costs). */
  move: Float64Array;
  /** The app's hold of the window's length, after costs. */
  cost: Float64Array;
  /** 1 when the spike was reached, 0 when not (a basket: the share of its stocks), NaN when not known. */
  spike: Float64Array;
  /** Close-to-close move into the bar. */
  ret: Float64Array;
  /** The largest fall within the window, against the entry. */
  fall: Float64Array;
  /** Bars until the spike, and the worst fall before it, where it was reached. */
  spikeBars: Float64Array;
  spikeFall: Float64Array;
  /** 20-bar volatility up to the bar (standard deviation of close-to-close moves). */
  vol: Float64Array;
  /** The path: bar k (1..window) at [t * window + k - 1], against the entry. */
  path: Float32Array;
  /** Moves after the fixed horizons (section A), and bars until ±levels within 20 bars (B). */
  horizon: Float32Array; // [t * H + h]
  until: Float32Array; // [t * 2L + 2j (up) | 2j+1 (down)], NaN = never within 20 bars
}

export interface LabWatchedSeries {
  open: ArrayLike<number>;
  high: ArrayLike<number>;
  low: ArrayLike<number>;
  close: ArrayLike<number>;
  /** `longGapsAhead` of its days, when it has gaps. */
  gaps?: ArrayLike<number>;
}

const pos = (x: number | undefined): x is number => x !== undefined && Number.isFinite(x) && x > 0;

/**
 * The figures of one series (see LabWatchedFigures). `spikePct` and `window` are the run's win;
 * `slippageBps` the run's costs. Only bars whose window ends inside the series are figured, so a
 * series read through the end of the search period never reaches past it.
 */
export function watchedFigures(
  s: LabWatchedSeries,
  window: number,
  spikePct: number | null,
  slippageBps: number,
): LabWatchedFigures {
  const n = s.close.length;
  const W = Math.min(window, PATH_MAX);
  const H = LAB_EVENT_HORIZONS.length;
  const L = LAB_EVENT_LEVELS.length;
  const f: LabWatchedFigures = {
    move: new Float64Array(n).fill(NaN),
    cost: new Float64Array(n).fill(NaN),
    spike: new Float64Array(n).fill(NaN),
    ret: new Float64Array(n).fill(NaN),
    fall: new Float64Array(n).fill(NaN),
    spikeBars: new Float64Array(n).fill(NaN),
    spikeFall: new Float64Array(n).fill(NaN),
    vol: new Float64Array(n).fill(NaN),
    path: new Float32Array(n * W).fill(NaN),
    horizon: new Float32Array(n * H).fill(NaN),
    until: new Float32Array(n * 2 * L).fill(NaN),
  };
  const slip = slippageBps / 10_000;
  // Close-to-close moves and their 20-bar standard deviation.
  const r = f.ret;
  for (let t = 1; t < n; t++) {
    const a = s.close[t - 1];
    const b = s.close[t];
    if (pos(a) && pos(b) && (!s.gaps || (s.gaps[t - 1] ?? n) >= t)) r[t] = b / a - 1;
  }
  for (let t = LAB_EVENT_VOL_BARS; t < n; t++) {
    let sum = 0;
    let sq = 0;
    let k = 0;
    for (let i = t - LAB_EVENT_VOL_BARS + 1; i <= t; i++) {
      const x = r[i] as number;
      if (!Number.isFinite(x)) continue;
      sum += x;
      sq += x * x;
      k++;
    }
    if (k >= LAB_EVENT_VOL_BARS - 2) f.vol[t] = Math.sqrt(Math.max(0, sq / k - (sum / k) ** 2));
  }
  for (let t = 0; t + window + 1 < n; t++) {
    const reach = s.gaps ? (s.gaps[t] ?? n) : n;
    const e = s.open[t + 1];
    if (!pos(e)) continue;
    // The window, and the next bar's open the app's hold sells at.
    const last = t + window;
    if (reach < last + 1) continue;
    let lo = Infinity;
    let ok = true;
    let spikeAt = -1;
    let fallBefore = Infinity;
    for (let k = 1; k <= window; k++) {
      const c = s.close[t + k];
      const l = s.low[t + k];
      if (!pos(c) || !pos(l)) {
        ok = false;
        break;
      }
      lo = Math.min(lo, l);
      if (k <= W) f.path[t * W + k - 1] = c / e - 1;
      if (spikePct !== null && spikeAt < 0) {
        fallBefore = Math.min(fallBefore, l);
        // The app's spike: a close at least the move above the entry's fill, costs included.
        if (((c - e * (1 + slip)) / (e * (1 + slip))) * 100 >= spikePct) spikeAt = k;
      }
    }
    const exit = s.open[last + 1];
    if (!ok || !pos(exit)) {
      for (let k = 0; k < W; k++) f.path[t * W + k] = NaN;
      continue;
    }
    f.move[t] = (s.close[last] as number) / e - 1;
    f.cost[t] = (exit * (1 - slip)) / (e * (1 + slip)) - 1;
    f.fall[t] = lo / e - 1;
    if (spikePct !== null) {
      f.spike[t] = spikeAt > 0 ? 1 : 0;
      if (spikeAt > 0) {
        f.spikeBars[t] = spikeAt;
        f.spikeFall[t] = fallBefore / e - 1;
      }
    }
  }
  // Sections A and B: the shared table's measures, from the same bars.
  for (let t = 0; t + 20 < n; t++) {
    const e = s.open[t + 1];
    if (!pos(e) || (s.gaps && (s.gaps[t] ?? n) < t + 20)) continue;
    let ok = true;
    for (let k = 1; k <= 20 && ok; k++) {
      const c = s.close[t + k];
      const h = s.high[t + k];
      const l = s.low[t + k];
      if (!pos(c) || !pos(h) || !pos(l)) {
        ok = false;
        break;
      }
      const hz = (LAB_EVENT_HORIZONS as readonly number[]).indexOf(k);
      if (hz >= 0) f.horizon[t * H + hz] = c / e - 1;
      for (let j = 0; j < L; j++) {
        const x = (LAB_EVENT_LEVELS[j] as number) / 100;
        const u = t * 2 * L + 2 * j;
        if (Number.isNaN(f.until[u] as number) && h >= e * (1 + x)) f.until[u] = k;
        if (Number.isNaN(f.until[u + 1] as number) && l <= e * (1 - x)) f.until[u + 1] = k;
      }
    }
    if (!ok) {
      for (let h = 0; h < H; h++) f.horizon[t * H + h] = NaN;
      for (let j = 0; j < 2 * L; j++) f.until[t * 2 * L + j] = NaN;
      continue;
    }
    // Never within 20 bars: +Infinity, apart from "not known" (NaN).
    for (let j = 0; j < 2 * L; j++)
      if (Number.isNaN(f.until[t * 2 * L + j] as number)) f.until[t * 2 * L + j] = Infinity;
  }
  return f;
}

// ---------------------------------------------------------------------------------------------
// Small statistics

const finite = (x: number) => Number.isFinite(x);
const fin = (x: number): number | null => (Number.isFinite(x) ? x : null);

export function mean(xs: ArrayLike<number>): number {
  let s = 0;
  let k = 0;
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i] as number;
    if (finite(x)) {
      s += x;
      k++;
    }
  }
  return k ? s / k : NaN;
}

export function median(xs: number[]): number {
  const v = xs.filter(finite).sort((a, b) => a - b);
  if (v.length === 0) return NaN;
  const m = v.length >> 1;
  return v.length % 2 ? (v[m] as number) : ((v[m - 1] as number) + (v[m] as number)) / 2;
}

/** Newey-West t of a series' mean (Bartlett weights), as the engine's hac_t. */
export function hacT(x: ArrayLike<number>, lag: number): number {
  const n = x.length;
  if (n < 2) return 0;
  let m = 0;
  for (let i = 0; i < n; i++) m += x[i] as number;
  m /= n;
  let v = 0;
  for (let i = 0; i < n; i++) v += ((x[i] as number) - m) ** 2;
  v /= n;
  for (let k = 1; k <= Math.min(lag, n - 1); k++) {
    let c = 0;
    for (let i = k; i < n; i++) c += ((x[i] as number) - m) * ((x[i - k] as number) - m);
    v += (2 * (1 - k / (lag + 1)) * c) / n;
  }
  return v > 0 ? m / Math.sqrt(v / n) : 0;
}

/** A plain t of a sample's mean. */
export function plainT(xs: number[]): number {
  const v = xs.filter(finite);
  const n = v.length;
  if (n < 2) return 0;
  const m = v.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1));
  return sd > 0 ? m / (sd / Math.sqrt(n)) : 0;
}

/**
 * The one-sided 5% bar of a t distribution with `df` degrees of freedom (the 95th percentile),
 * from the Cornish-Fisher expansion around the normal's 1.6449: within 0.001 from 5 degrees of
 * freedom, within 0.02 at 2; Infinity below 1.
 */
export function tCrit95(df: number): number {
  if (!(df >= 1)) return Infinity;
  if (df === 1) return 6.3138;
  if (df === 2) return 2.92;
  const z = 1.6448536269514722;
  const z3 = z ** 3;
  const z5 = z ** 5;
  const z7 = z ** 7;
  return (
    z +
    (z3 + z) / (4 * df) +
    (5 * z5 + 16 * z3 + 3 * z) / (96 * df ** 2) +
    (3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / (384 * df ** 3)
  );
}

/**
 * The per-event mean of values grouped by day, and its t (N990): the mean weights every event
 * equally; its standard error comes from the daily sums, Newey-West with Bartlett weights over
 * `lag` days, so overlapping windows on neighbouring days are allowed for. `sum` and `cnt` are
 * by calendar day (0 where there are no events).
 */
export function eventT(
  sum: ArrayLike<number>,
  cnt: ArrayLike<number>,
  lag: number,
): { mean: number; t: number; days: number } {
  const D = sum.length;
  let S = 0;
  let N = 0;
  let days = 0;
  for (let d = 0; d < D; d++) {
    S += sum[d] as number;
    N += cnt[d] as number;
    if ((cnt[d] as number) > 0) days++;
  }
  if (N === 0) return { mean: NaN, t: 0, days: 0 };
  const m = S / N;
  const u = new Float64Array(D);
  for (let d = 0; d < D; d++) u[d] = (sum[d] as number) - m * (cnt[d] as number);
  let v = 0;
  for (let d = 0; d < D; d++) v += (u[d] as number) ** 2;
  for (let k = 1; k <= Math.min(lag, D - 1); k++) {
    let c = 0;
    for (let d = k; d < D; d++) c += (u[d] as number) * (u[d - k] as number);
    v += 2 * (1 - k / (lag + 1)) * c;
  }
  const se = v > 0 ? Math.sqrt(v) / N : 0;
  return { mean: m, t: se > 0 ? m / se : 0, days };
}

export function percentile(xs: number[], p: number): number {
  const v = xs.filter(finite).sort((a, b) => a - b);
  if (v.length === 0) return NaN;
  const i = (p / 100) * (v.length - 1);
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return (v[lo] as number) + ((v[hi] as number) - (v[lo] as number)) * (i - lo);
}

/** A small seeded generator, so a run's shuffles come out the same each time. */
export function rng(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** VIX thirds of each day: 0, 1 or 2 by the period's own cut points, -1 without a value. */
export function vixThirds(vix: ArrayLike<number>): Int8Array {
  const v: number[] = [];
  for (let i = 0; i < vix.length; i++) if (pos(vix[i])) v.push(vix[i] as number);
  const a = percentile(v, 100 / 3);
  const b = percentile(v, 200 / 3);
  const out = new Int8Array(vix.length).fill(-1);
  for (let i = 0; i < vix.length; i++) {
    const x = vix[i];
    if (pos(x)) out[i] = x <= a ? 0 : x <= b ? 1 : 2;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The shared parts of the screen

interface EventRow {
  /** Index into the calendar. */
  day: number;
  move: number;
  first: number; // the first yardstick's move for this event
  cost: number;
  spike: number;
  fall: number;
  spikeBars: number;
  spikeFall: number;
}

function numbers(rows: EventRow[]): LabEventScreen['numbers'] {
  return {
    move: fin(mean(rows.map((r) => r.move))),
    spikeShare: fin(mean(rows.map((r) => r.spike))),
    fall: fin(median(rows.map((r) => r.fall))),
    afterCosts: fin(mean(rows.map((r) => r.cost))),
  };
}

function way(rows: EventRow[]): LabEventScreen['way'] {
  const w = rows.filter((r) => r.spike === 1);
  return {
    winners: w.length,
    medianBars: fin(median(w.map((r) => r.spikeBars))),
    medianFall: fin(median(w.map((r) => r.spikeFall))),
  };
}

function years(rows: EventRow[], yearOf: (day: number) => number): LabEventScreen['years'] {
  const by = new Map<number, EventRow[]>();
  for (const r of rows) {
    const y = yearOf(r.day);
    by.set(y, [...(by.get(y) ?? []), r]);
  }
  return [...by.keys()]
    .sort((a, b) => a - b)
    .slice(-20)
    .map((year) => {
      const rs = by.get(year) as EventRow[];
      return {
        year,
        events: rs.length,
        move: fin(mean(rs.map((r) => r.move))),
        diff: fin(mean(rs.map((r) => r.move - r.first))),
      };
    });
}

function topFiveShare(rows: EventRow[]): number | null {
  const d = rows.map((r) => r.move - r.first).filter(finite);
  const total = d.reduce((a, b) => a + b, 0);
  if (!(total > 0) || d.length < 6) return null;
  const top = [...d].sort((a, b) => b - a).slice(0, 5);
  return top.reduce((a, b) => a + b, 0) / total;
}

/** Mean of a path matrix's rows at the given bars. */
function pathMean(
  rows: { f: LabWatchedFigures; t: number; weight?: number }[],
  W: number,
): (number | null)[] {
  const sum = new Float64Array(W);
  const cnt = new Float64Array(W);
  for (const { f, t, weight = 1 } of rows)
    for (let k = 0; k < W; k++) {
      const x = f.path[t * W + k] as number;
      if (finite(x)) {
        sum[k] = (sum[k] as number) + x * weight;
        cnt[k] = (cnt[k] as number) + weight;
      }
    }
  return [
    0,
    ...Array.from(sum, (s, k) => ((cnt[k] as number) > 0 ? s / (cnt[k] as number) : null)),
  ];
}

/** Section B for a set of rows: share never within 20 bars, and the median bars among the rest. */
function reachOf(
  rows: { f: LabWatchedFigures; t: number }[],
  j: number,
  side: 0 | 1,
): { never: number; median: number } {
  const L = LAB_EVENT_LEVELS.length;
  const v: number[] = [];
  let never = 0;
  let known = 0;
  for (const { f, t } of rows) {
    const x = f.until[t * 2 * L + 2 * j + side] as number;
    if (Number.isNaN(x)) continue;
    known++;
    if (x === Infinity) never++;
    else v.push(x);
  }
  return { never: known ? never / known : NaN, median: median(v) };
}

function horizonOf(rows: { f: LabWatchedFigures; t: number }[], h: number): number {
  const H = LAB_EVENT_HORIZONS.length;
  return mean(rows.map(({ f, t }) => f.horizon[t * H + h] as number));
}

// ---------------------------------------------------------------------------------------------
// Each stock watched on itself

export interface LabEachStock {
  f: LabWatchedFigures;
  /** Calendar index of each of the stock's bars. */
  dayIndex: Int32Array;
  /** Whether the stock was a member on each of its bars. */
  member: Uint8Array;
  /** Its event bars (indices into its own bars). */
  events: number[];
}

export interface LabEachInput {
  stocks: LabEachStock[];
  /** The calendar: every session of the search period. */
  days: string[];
  /** VIX third of each calendar day. */
  thirds: Int8Array;
  window: number;
  seed?: number;
  shuffles?: number;
  /** The side tested (N980); a rise when left out. */
  side?: LabEventSide;
  /**
   * The control (N990): 'same-day' (scorer v2, the default) keeps each event's day and moves it to
   * another member that day; 'stock-year' (scorer v1) moves it to another day of its own stock in
   * the same year and VIX third, kept for the known-answer check and old runs.
   */
  control?: 'same-day' | 'stock-year';
}

/**
 * Each stock watched on itself (see the module's note). Scorer v2 (N990): the figure judged for
 * each yardstick is the per-event mean excess's t (errors from the daily sums, overlap allowed
 * for), against shuffled copies that keep each event's day and move it to another member that day,
 * and against a one-sided 5% t bar with no shuffle; both must pass. Scorer v1 (`control:
 * 'stock-year'`): the daily basket's t against copies moved to other days of the same stock.
 */
export function scoreEachStock(input: LabEachInput): LabEventScreen {
  const { stocks, days, thirds, window } = input;
  const D = days.length;
  const W = Math.min(window, PATH_MAX);
  const yearOf = (d: number) => Number((days[d] as string).slice(0, 4));
  // The day's average stock, and the average of each tenth of volatility.
  const daySum = new Float64Array(D);
  const dayCnt = new Float64Array(D);
  const vols: number[][] = Array.from({ length: D }, () => []);
  for (const s of stocks)
    for (let t = 0; t < s.dayIndex.length; t++) {
      if (!s.member[t]) continue;
      const m = s.f.move[t] as number;
      if (!finite(m)) continue;
      const d = s.dayIndex[t] as number;
      daySum[d] = (daySum[d] as number) + m;
      dayCnt[d] = (dayCnt[d] as number) + 1;
      const v = s.f.vol[t] as number;
      if (finite(v)) (vols[d] as number[]).push(v);
    }
  const cuts = vols.map((v) => {
    const s = [...v].sort((a, b) => a - b);
    return Array.from({ length: 9 }, (_, k) => s[Math.floor(((k + 1) * s.length) / 10)] ?? NaN);
  });
  const tenth = (d: number, v: number) => {
    if (!finite(v)) return -1;
    const c = cuts[d] as number[];
    let q = 0;
    while (q < 9 && v >= (c[q] as number)) q++;
    return q;
  };
  const tenSum = new Float64Array(D * 10);
  const tenCnt = new Float64Array(D * 10);
  for (const s of stocks)
    for (let t = 0; t < s.dayIndex.length; t++) {
      const m = s.f.move[t] as number;
      if (!s.member[t] || !finite(m)) continue;
      const d = s.dayIndex[t] as number;
      const q = tenth(d, s.f.vol[t] as number);
      if (q < 0) continue;
      tenSum[d * 10 + q] = (tenSum[d * 10 + q] as number) + m;
      tenCnt[d * 10 + q] = (tenCnt[d * 10 + q] as number) + 1;
    }
  const avg = (d: number) =>
    (dayCnt[d] as number) > 0 ? (daySum[d] as number) / (dayCnt[d] as number) : NaN;
  const avgTen = (d: number, v: number) => {
    const q = tenth(d, v);
    if (q < 0) return NaN;
    const c = tenCnt[d * 10 + q] as number;
    return c > 0 ? (tenSum[d * 10 + q] as number) / c : NaN;
  };
  // The events with a figure, and the pools their shuffles draw from.
  interface Ev {
    s: number;
    t: number;
    d: number;
  }
  const evs: Ev[] = [];
  const pools = new Map<string, number[]>();
  stocks.forEach((s, si) => {
    for (let t = 0; t < s.dayIndex.length; t++) {
      if (!s.member[t] || !finite(s.f.move[t] as number)) continue;
      const d = s.dayIndex[t] as number;
      const key = `${si}:${yearOf(d)}:${thirds[d]}`;
      const p = pools.get(key);
      if (p) p.push(t);
      else pools.set(key, [t]);
    }
    for (const t of s.events)
      if (s.member[t] && finite(s.f.move[t] as number))
        evs.push({ s: si, t, d: s.dayIndex[t] as number });
  });
  const excessOf = (e: Ev, which: 'first' | 'second') => {
    const st = stocks[e.s] as LabEachStock;
    const m = st.f.move[e.t] as number;
    const y = which === 'first' ? avg(e.d) : avgTen(e.d, st.f.vol[e.t] as number);
    return finite(m) && finite(y) ? m - y : NaN;
  };
  const sums = (set: Ev[], which: 'first' | 'second') => {
    const sum = new Float64Array(D);
    const cnt = new Float64Array(D);
    for (const e of set) {
      const x = excessOf(e, which);
      if (!finite(x)) continue;
      sum[e.d] = (sum[e.d] as number) + x;
      cnt[e.d] = (cnt[e.d] as number) + 1;
    }
    return { sum, cnt };
  };
  const series = (set: Ev[], which: 'first' | 'second') => {
    const { sum, cnt } = sums(set, which);
    return Float64Array.from(sum, (x, d) => ((cnt[d] as number) > 0 ? x / (cnt[d] as number) : 0));
  };
  const lag = Math.max(window - 1, 0);
  // Scorer v2 (N990): the per-event t with day-sum errors; v1: the daily basket's t.
  const v2 = (input.control ?? 'same-day') === 'same-day';
  const tOf = (set: Ev[], which: 'first' | 'second') => {
    if (!v2) return hacT(series(set, which), lag);
    const { sum, cnt } = sums(set, which);
    return eventT(sum, cnt, lag).t;
  };
  const t1 = tOf(evs, 'first');
  const t2 = tOf(evs, 'second');
  // Month blocks: the daily basket summed by month, a plain t across months.
  const monthT = (() => {
    const s = series(evs, 'first');
    const by = new Map<string, number>();
    for (let d = 0; d < D; d++) {
      const k = (days[d] as string).slice(0, 7);
      by.set(k, (by.get(k) ?? 0) + (s[d] as number));
    }
    return plainT([...by.values()]);
  })();
  // The mean excess weighted by day (each event day once), the event days, and the no-shuffle bar.
  const perDayOf = (which: 'first' | 'second') => {
    const { sum, cnt } = sums(evs, which);
    let acc = 0;
    let n = 0;
    for (let d = 0; d < D; d++)
      if ((cnt[d] as number) > 0) {
        acc += (sum[d] as number) / (cnt[d] as number);
        n++;
      }
    return { perDay: n > 0 ? acc / n : NaN, days: n };
  };
  const pd1 = perDayOf('first');
  const pd2 = perDayOf('second');
  const crit1 = v2 ? tCrit95(pd1.days - 1) : -Infinity;
  const crit2 = v2 ? tCrit95(pd2.days - 1) : -Infinity;
  // The control.
  const random = rng(input.seed ?? 1);
  const shuffles = input.shuffles ?? LAB_EVENT_SHUFFLES;
  const s1: number[] = [];
  const s2: number[] = [];
  if (v2) {
    // Each event keeps its day and moves to a member of that day, without replacement within the
    // day: any member for the first yardstick, one in the same tenth of volatility for the second.
    const dayPool: { s: number; t: number }[][] = Array.from({ length: D }, () => []);
    const tenPool: { s: number; t: number }[][] = Array.from({ length: D * 10 }, () => []);
    stocks.forEach((s, si) => {
      for (let t = 0; t < s.dayIndex.length; t++) {
        if (!s.member[t] || !finite(s.f.move[t] as number)) continue;
        const d = s.dayIndex[t] as number;
        (dayPool[d] as { s: number; t: number }[]).push({ s: si, t });
        const q = tenth(d, s.f.vol[t] as number);
        if (q >= 0) (tenPool[d * 10 + q] as { s: number; t: number }[]).push({ s: si, t });
      }
    });
    const evTen = evs.map((e) => {
      const q = tenth(e.d, (stocks[e.s] as LabEachStock).f.vol[e.t] as number);
      return q < 0 ? -1 : e.d * 10 + q;
    });
    const draw = (pools: { s: number; t: number }[][], keys: number[]) => {
      const used = new Map<number, Set<number>>();
      const out: Ev[] = [];
      evs.forEach((e, i) => {
        const key = keys[i] as number;
        if (key < 0) return;
        const pool = pools[key] as { s: number; t: number }[];
        const taken = used.get(key) ?? new Set<number>();
        used.set(key, taken);
        if (taken.size >= pool.length) return;
        let j = Math.floor(random() * pool.length);
        while (taken.has(j)) j = (j + 1) % pool.length;
        taken.add(j);
        const m = pool[j] as { s: number; t: number };
        out.push({ s: m.s, t: m.t, d: e.d });
      });
      return out;
    };
    const evDay = evs.map((e) => e.d);
    for (let k = 0; k < shuffles; k++) {
      s1.push(tOf(draw(dayPool, evDay), 'first'));
      s2.push(tOf(draw(tenPool, evTen), 'second'));
    }
  } else {
    // Scorer v1: each event moved to other days of its own stock in the same year and VIX third.
    const evPool = evs.map((e) => pools.get(`${e.s}:${yearOf(e.d)}:${thirds[e.d]}`) ?? [e.t]);
    for (let k = 0; k < shuffles; k++) {
      const used = new Map<number[], Set<number>>();
      const moved: Ev[] = evs.map((e, i) => {
        const pool = evPool[i] as number[];
        const taken = used.get(pool) ?? new Set<number>();
        used.set(pool, taken);
        let t = pool[Math.floor(random() * pool.length)] as number;
        for (let tries = 0; taken.has(t) && tries < 20; tries++)
          t = pool[Math.floor(random() * pool.length)] as number;
        taken.add(t);
        return { s: e.s, t, d: (stocks[e.s] as LabEachStock).dayIndex[t] as number };
      });
      s1.push(tOf(moved, 'first'));
      s2.push(tOf(moved, 'second'));
    }
  }
  const side = input.side ?? 'rise';
  const { bar1, bar2, low1, low2, hi1, hi2, lo1, lo2, passRate } = sideControl(
    s1,
    s2,
    side,
    crit1,
    crit2,
  );
  const rows: EventRow[] = evs.map((e) => {
    const f = (stocks[e.s] as LabEachStock).f;
    return {
      day: e.d,
      move: f.move[e.t] as number,
      first: avg(e.d),
      cost: f.cost[e.t] as number,
      spike: f.spike[e.t] as number,
      fall: f.fall[e.t] as number,
      spikeBars: f.spikeBars[e.t] as number,
      spikeFall: f.spikeFall[e.t] as number,
    };
  });
  const evMove = mean(rows.map((r) => r.move));
  const firstMove = mean(rows.map((r) => r.first));
  const secondMove = mean(
    evs.map((e) => avgTen(e.d, (stocks[e.s] as LabEachStock).f.vol[e.t] as number)),
  );
  const yard = (
    key: LabEventYardstick['key'],
    words: string,
    move: number,
    stat: number,
    bar: number,
    low: number,
    hi: number,
    lo: number,
    pd: { perDay: number; days: number },
    crit: number,
  ): LabEventYardstick => {
    const rise = finite(stat) && stat > crit;
    const fall = finite(stat) && stat < -crit;
    return {
      key,
      words,
      move: fin(move),
      diff: fin(evMove - move),
      stat: fin(stat),
      bar: fin(bar),
      pass: finite(stat) && finite(bar) && stat > bar && stat > 0 && (!v2 || rise),
      barLow: fin(low),
      passFall: fallPass(stat, low) && (!v2 || fall),
      ...reachFields(evMove - move, stat, bar, low, hi, lo, true),
      ...(v2
        ? {
            perDay: fin(pd.perDay),
            noShuffle: { crit: fin(crit), df: Math.max(pd.days - 1, 0), rise, fall },
          }
        : {}),
      judged: true,
    };
  };
  // Paths: the events, the average stock and the same tenth on the event's day, per bar.
  const evPath = pathMean(
    evs.map((e) => ({ f: (stocks[e.s] as LabEachStock).f, t: e.t })),
    W,
  );
  const evDays = new Map<number, number>();
  for (const e of evs) evDays.set(e.d, (evDays.get(e.d) ?? 0) + 1);
  const peers = (which: 'first' | 'second') => {
    const sum = new Float64Array(W);
    const cnt = new Float64Array(W);
    const byDayTenth = new Map<string, number>();
    for (const e of evs) {
      const q = tenth(e.d, (stocks[e.s] as LabEachStock).f.vol[e.t] as number);
      const key = `${e.d}:${which === 'first' ? -1 : q}`;
      byDayTenth.set(key, (byDayTenth.get(key) ?? 0) + 1);
    }
    for (const s of stocks)
      for (let t = 0; t < s.dayIndex.length; t++) {
        if (!s.member[t]) continue;
        const d = s.dayIndex[t] as number;
        if (!evDays.has(d)) continue;
        const q = which === 'first' ? -1 : tenth(d, s.f.vol[t] as number);
        const w = byDayTenth.get(`${d}:${q}`);
        if (!w) continue;
        // Each event's peers count once: weighted by the day's events over the peers there.
        const n = which === 'first' ? (dayCnt[d] as number) : (tenCnt[d * 10 + q] as number);
        for (let k = 0; k < W; k++) {
          const x = s.f.path[t * W + k] as number;
          if (!finite(x) || !(n > 0)) continue;
          sum[k] = (sum[k] as number) + (x * w) / n;
          cnt[k] = (cnt[k] as number) + w / n;
        }
      }
    return [
      0,
      ...Array.from(sum, (x, k) => ((cnt[k] as number) > 0 ? x / (cnt[k] as number) : null)),
    ];
  };
  // Sections A and B against the average stock on the same days.
  const evRows = evs.map((e) => ({ f: (stocks[e.s] as LabEachStock).f, t: e.t }));
  const sameDays: { f: LabWatchedFigures; t: number }[] = [];
  for (const s of stocks)
    for (let t = 0; t < s.dayIndex.length; t++)
      if (s.member[t] && finite(s.f.move[t] as number) && evDays.has(s.dayIndex[t] as number))
        sameDays.push({ f: s.f, t });
  const without = evs.filter((e) => yearOf(e.d) !== 2020);
  const wRows = rows.filter((r) => yearOf(r.day) !== 2020);
  const yardsticks = [
    yard(
      'average',
      'the average stock on the same day',
      firstMove,
      t1,
      bar1,
      low1,
      hi1,
      lo1,
      pd1,
      crit1,
    ),
    yard(
      'volatility',
      'stocks as volatile as the event’s stock on the same day (the same tenth of 20-day volatility)',
      secondMove,
      t2,
      bar2,
      low2,
      hi2,
      lo2,
      pd2,
      crit2,
    ),
  ];
  // Never "holds up" when the per-event and per-day differences disagree in sign (N990).
  const disagree =
    v2 &&
    yardsticks.some(
      (y) =>
        y.diff !== null &&
        y.perDay !== null &&
        y.perDay !== undefined &&
        Math.sign(y.diff) * Math.sign(y.perDay) < 0,
    );
  const sides = sideFields(side, yardsticks);
  if (disagree) delete sides.heldAs;
  return {
    scorer: 'each',
    ...(v2
      ? { scorerVersion: LAB_EACH_SCORER_VERSION, eventDays: pd1.days, weightsDisagree: disagree }
      : {}),
    window,
    events: evs.length,
    yardsticks,
    monthT: fin(monthT),
    control: { shuffles, passRate: fin(passRate), centre: [fin(mean(s1)), fin(mean(s2))] },
    ...sides,
    numbers: numbers(rows),
    path: { event: evPath, first: peers('first'), second: peers('second') },
    horizons: LAB_EVENT_HORIZONS.map((bars, h) => ({
      bars,
      event: fin(horizonOf(evRows, h)),
      first: fin(horizonOf(sameDays, h)),
      second: null,
      tested: bars === window,
    })),
    reach: LAB_EVENT_LEVELS.map((level, j) => {
      const up = reachOf(evRows, j, 0);
      const down = reachOf(evRows, j, 1);
      return {
        level,
        up: {
          never: fin(up.never),
          median: fin(up.median),
          firstNever: fin(reachOf(sameDays, j, 0).never),
        },
        down: {
          never: fin(down.never),
          median: fin(down.median),
          firstNever: fin(reachOf(sameDays, j, 1).never),
        },
      };
    }),
    way: way(rows),
    years: years(rows, yearOf),
    without2020: {
      events: without.length,
      diff: fin(mean(wRows.map((r) => r.move - r.first))),
      stat: fin(tOf(without, 'first')),
    },
    topFiveShare: topFiveShare(rows),
  };
}

// ---------------------------------------------------------------------------------------------
// A time series: a named instrument, another named one, or the basket of every stock

export interface LabSeriesInput {
  f: LabWatchedFigures;
  /** The watched series' days (its bars are the calendar). */
  days: string[];
  thirds: Int8Array;
  /** Event bars on the watched series, oldest first; kept a window apart. */
  events: number[];
  window: number;
  seed?: number;
  shuffles?: number;
  /** The side tested (N980); a rise when left out. */
  side?: LabEventSide;
}

/** Events kept at least a window apart: the first of each run of events. */
export function apartEvents(events: readonly number[], window: number): number[] {
  const out: number[] = [];
  for (const t of events) if (out.length === 0 || t - (out.at(-1) as number) > window) out.push(t);
  return out;
}

/**
 * The matched yardstick: for each event, up to 5 bars of the same year (then the neighbouring
 * years) that are neither event bars nor inside an event's window, in its VIX third, nearest by
 * 20-bar volatility. Returns the matches of each event (empty: left out).
 */
export function matchEvents(
  f: LabWatchedFigures,
  years: Int32Array,
  thirds: Int8Array,
  events: readonly number[],
  window: number,
): number[][] {
  const n = f.move.length;
  const out = new Uint8Array(n);
  for (const e of events) for (let k = e; k <= Math.min(n - 1, e + window); k++) out[k] = 1;
  const sorted = sortedPools(f, years, thirds);
  return events.map((e) => {
    const v = f.vol[e] as number;
    if (!finite(v) || thirds[e] === -1) return [];
    const y = years[e] as number;
    const own = sorted.get(`${y}:${thirds[e]}`);
    if (own && own.some((t) => !out[t])) return nearest(f.vol, own, out, v);
    // No match in its own year: widen to the neighbouring years (rare; the plain way).
    const pool = [y - 1, y + 1].flatMap((yy) =>
      Array.from(sorted.get(`${yy}:${thirds[e]}`) ?? []).filter((t) => !out[t]),
    );
    if (pool.length === 0) return [];
    return pool
      .map((t) => [t, Math.abs((f.vol[t] as number) - v)] as const)
      .sort((a, b) => a[1] - b[1] || a[0] - b[0])
      .slice(0, LAB_EVENT_MATCHES)
      .map(([t]) => t);
  });
}

/**
 * Each year and third's bars with a move and a volatility, sorted by volatility then bar, kept
 * for the series (the shuffles match against the same pools, less their own event windows).
 */
const POOLS = new WeakMap<
  Float64Array,
  { years: Int32Array; thirds: Int8Array; pools: Map<string, Int32Array> }
>();
function sortedPools(f: LabWatchedFigures, years: Int32Array, thirds: Int8Array) {
  const had = POOLS.get(f.vol);
  if (had && had.thirds === thirds && sameYears(had.years, years)) return had.pools;
  const byKey = new Map<string, number[]>();
  for (let t = 0; t < f.move.length; t++) {
    if (!finite(f.move[t] as number) || !finite(f.vol[t] as number)) continue;
    const key = `${years[t]}:${thirds[t]}`;
    const p = byKey.get(key);
    if (p) p.push(t);
    else byKey.set(key, [t]);
  }
  const out = new Map<string, Int32Array>();
  for (const [k, p] of byKey)
    out.set(
      k,
      Int32Array.from(p.sort((a, b) => (f.vol[a] as number) - (f.vol[b] as number) || a - b)),
    );
  POOLS.set(f.vol, { years, thirds, pools: out });
  return out;
}

function sameYears(a: Int32Array, b: Int32Array): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The 5 bars nearest in volatility to `v` (ties by the earlier bar), leaving out `skip`: the same
 * as sorting the whole pool by distance, from the bars on either side of `v`.
 */
function nearest(vol: Float64Array, pool: Int32Array, skip: Uint8Array, v: number): number[] {
  let lo = 0;
  let hi = pool.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((vol[pool[mid] as number] as number) < v) lo = mid + 1;
    else hi = mid;
  }
  // Gather from both sides until 5 are held and nothing further out can be as near.
  const got: [number, number][] = [];
  let l = lo - 1;
  let r = lo;
  const dist = (i: number) => Math.abs((vol[pool[i] as number] as number) - v);
  for (;;) {
    while (l >= 0 && skip[pool[l] as number]) l--;
    while (r < pool.length && skip[pool[r] as number]) r++;
    const dl = l >= 0 ? dist(l) : Infinity;
    const dr = r < pool.length ? dist(r) : Infinity;
    const next = Math.min(dl, dr);
    if (next === Infinity) break;
    if (got.length >= LAB_EVENT_MATCHES && next > (got[got.length - 1] as [number, number])[1])
      break;
    if (dl <= dr) got.push([pool[l--] as number, dl]);
    else got.push([pool[r++] as number, dr]);
    got.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  }
  return got.slice(0, LAB_EVENT_MATCHES).map(([t]) => t);
}

interface SeriesFigures {
  d1: number;
  d2: number;
  unmatched: number;
  other: number;
  matchedMove: number;
  matches: number[][];
}

function seriesFigures(
  f: LabWatchedFigures,
  years: Int32Array,
  thirds: Int8Array,
  events: readonly number[],
  window: number,
): SeriesFigures {
  const isEvent = new Uint8Array(f.move.length);
  for (const e of events) isEvent[e] = 1;
  let s = 0;
  let k = 0;
  for (let t = 0; t < f.move.length; t++) {
    const m = f.move[t] as number;
    if (!isEvent[t] && finite(m)) {
      s += m;
      k++;
    }
  }
  const other = k ? s / k : NaN;
  const evMove = mean(events.map((e) => f.move[e] as number));
  const matches = matchEvents(f, years, thirds, events, window);
  const diffs: number[] = [];
  const mm: number[] = [];
  let unmatched = 0;
  events.forEach((e, i) => {
    const m = matches[i] as number[];
    if (m.length === 0) {
      unmatched++;
      return;
    }
    const y = mean(m.map((t) => f.move[t] as number));
    mm.push(y);
    diffs.push((f.move[e] as number) - y);
  });
  return {
    d1: evMove - other,
    d2: mean(diffs),
    unmatched,
    other,
    matchedMove: mean(mm),
    matches,
  };
}

/** A time series (see the module's note); the figure judged is the difference itself. */
export function scoreSeries(input: LabSeriesInput): LabEventScreen {
  const { f, days, thirds, window } = input;
  const n = f.move.length;
  const W = Math.min(window, PATH_MAX);
  const years = Int32Array.from(days, (d) => Number(d.slice(0, 4)));
  const events = input.events.filter((e) => finite(f.move[e] as number));
  const real = seriesFigures(f, years, thirds, events, window);
  // The control: each event to a day of its year in its VIX third, kept a window apart.
  const pools = new Map<string, number[]>();
  for (let t = 0; t < n; t++) {
    if (!finite(f.move[t] as number)) continue;
    const key = `${years[t]}:${thirds[t]}`;
    const p = pools.get(key);
    if (p) p.push(t);
    else pools.set(key, [t]);
  }
  const random = rng(input.seed ?? 1);
  const shuffles = input.shuffles ?? LAB_EVENT_SHUFFLES;
  const c1: number[] = [];
  const c2: number[] = [];
  const near = new Int32Array(n);
  for (let k = 0; k < shuffles; k++) {
    const taken: number[] = [];
    // Bars within a window of one taken already (the same as looking through those taken).
    for (const e of events) {
      const pool = pools.get(`${years[e]}:${thirds[e]}`) ?? [e];
      let t = pool[Math.floor(random() * pool.length)] as number;
      for (let tries = 0; tries < 50 && (near[t] as number) > 0; tries++)
        t = pool[Math.floor(random() * pool.length)] as number;
      taken.push(t);
      for (let u = Math.max(0, t - window); u <= Math.min(n - 1, t + window); u++)
        near[u] = (near[u] as number) + 1;
    }
    for (const t of taken)
      for (let u = Math.max(0, t - window); u <= Math.min(n - 1, t + window); u++)
        near[u] = (near[u] as number) - 1;
    taken.sort((a, b) => a - b);
    const s = seriesFigures(f, years, thirds, taken, window);
    c1.push(s.d1);
    c2.push(s.unmatched / Math.max(taken.length, 1) > LAB_EVENT_UNMATCHED_MAX ? NaN : s.d2);
  }
  const side = input.side ?? 'rise';
  const { bar1, bar2, low1, low2, hi1, hi2, lo1, lo2, passRate } = sideControl(c1, c2, side);
  const judged = events.length > 0 && real.unmatched / events.length <= LAB_EVENT_UNMATCHED_MAX;
  const rows: EventRow[] = events.map((e) => ({
    day: e,
    move: f.move[e] as number,
    first: real.other,
    cost: f.cost[e] as number,
    spike: f.spike[e] as number,
    fall: f.fall[e] as number,
    spikeBars: f.spikeBars[e] as number,
    spikeFall: f.spikeFall[e] as number,
  }));
  const evMove = mean(rows.map((r) => r.move));
  const evSet = new Set(events);
  const others: { f: LabWatchedFigures; t: number }[] = [];
  for (let t = 0; t < n; t++)
    if (!evSet.has(t) && finite(f.move[t] as number)) others.push({ f, t });
  const matchedRows = real.matches.flatMap((m) => m.map((t) => ({ f, t, weight: 1 / m.length })));
  const evRows = events.map((t) => ({ f, t }));
  const withoutEv = events.filter((e) => years[e] !== 2020);
  const without = seriesFigures(f, years, thirds, withoutEv, window);
  const pass1 = finite(real.d1) && finite(bar1) && real.d1 > bar1 && real.d1 > 0;
  const pass2 = judged && finite(real.d2) && finite(bar2) && real.d2 > bar2 && real.d2 > 0;
  const H = LAB_EVENT_HORIZONS.length;
  const weightedHorizon = (h: number) => {
    let s = 0;
    let w = 0;
    for (const r of matchedRows) {
      const x = f.horizon[r.t * H + h] as number;
      if (finite(x)) {
        s += x * r.weight;
        w += r.weight;
      }
    }
    return w > 0 ? s / w : NaN;
  };
  const yardsticks: LabEventYardstick[] = [
    {
      key: 'other',
      words: 'every other day of the watched series',
      move: fin(real.other),
      diff: fin(real.d1),
      stat: fin(real.d1),
      bar: fin(bar1),
      pass: pass1,
      barLow: fin(low1),
      passFall: fallPass(real.d1, low1),
      ...reachFields(real.d1, real.d1, bar1, low1, hi1, lo1, false),
      judged: true,
    },
    {
      key: 'matched',
      words:
        'days of the same year in the same VIX third, the 5 nearest by 20-day volatility, outside every event’s window',
      move: fin(real.matchedMove),
      diff: fin(judged ? evMove - real.matchedMove : NaN),
      stat: fin(judged ? real.d2 : NaN),
      bar: fin(bar2),
      pass: pass2,
      barLow: fin(low2),
      passFall: judged && fallPass(real.d2, low2),
      ...reachFields(real.d2, real.d2, bar2, low2, hi2, lo2, false),
      judged,
      unmatched: real.unmatched,
    },
  ];
  return {
    scorer: 'series',
    window,
    events: events.length,
    yardsticks,
    control: { shuffles, passRate: fin(passRate) },
    ...sideFields(side, yardsticks),
    numbers: numbers(rows),
    path: {
      event: pathMean(evRows, W),
      first: pathMean(others, W),
      second: pathMean(matchedRows, W),
    },
    horizons: LAB_EVENT_HORIZONS.map((bars, h) => ({
      bars,
      event: fin(horizonOf(evRows, h)),
      first: fin(horizonOf(others, h)),
      second: fin(weightedHorizon(h)),
      tested: bars === window,
    })),
    reach: LAB_EVENT_LEVELS.map((level, j) => {
      const up = reachOf(evRows, j, 0);
      const down = reachOf(evRows, j, 1);
      return {
        level,
        up: {
          never: fin(up.never),
          median: fin(up.median),
          firstNever: fin(reachOf(others, j, 0).never),
        },
        down: {
          never: fin(down.never),
          median: fin(down.median),
          firstNever: fin(reachOf(others, j, 1).never),
        },
      };
    }),
    way: way(rows),
    years: years.length ? yearsOfSeries(rows, years) : [],
    without2020: { events: withoutEv.length, diff: fin(without.d1), stat: fin(without.d1) },
    topFiveShare: topFiveShare(rows),
  };
}

function yearsOfSeries(rows: EventRow[], y: Int32Array): LabEventScreen['years'] {
  return years(rows, (d) => y[d] as number);
}

/** The verdict sentence (v3 §4.1) from a screen; never "works" or "buy". */
export function screenVerdict(
  screen: LabEventScreen,
  watched: string,
  paths: boolean,
): { code: 'holds' | 'volatile' | 'none' | 'paths'; text: string } {
  const pct = (x: number | null) =>
    x === null ? '–' : `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(2)}%`;
  const [a, b] = screen.yardsticks as [LabEventYardstick, LabEventYardstick];
  const over = `over ${screen.window} bar${screen.window === 1 ? '' : 's'}`;
  if (paths)
    return {
      code: 'paths',
      text: `Paths only: the VIX can't be bought, so there is no verdict. After the event it moved ${pct(screen.numbers.move)} on average ${over}.`,
    };
  const side = screen.side ?? 'rise';
  const twin = b.key === 'matched' ? 'days' : 'stocks';
  // Scorer v2 (N990): the two ways of counting disagree, so neither is trusted.
  if (screen.weightsDisagree) {
    const y =
      [a, b].find(
        (x) =>
          x.diff !== null &&
          x.perDay !== null &&
          x.perDay !== undefined &&
          Math.sign(x.diff) * Math.sign(x.perDay) < 0,
      ) ?? a;
    const against = y === a ? a.words : `equally volatile ${twin}`;
    return {
      code: 'none',
      text: `No difference can be seen: per event the stock moved ${pct(y.diff)} against ${against} ${over}, but per day ${pct(y.perDay ?? null)}. The two ways of counting disagree, so neither is trusted.`,
    };
  }
  if (screen.heldAs === 'rise' || (side === 'rise' && a.pass && b.pass))
    return {
      code: 'holds',
      text: `Holds up against both yardsticks${side === 'rise' ? '' : ' as a rise'}: after the event ${watched} moved ${pct(screen.numbers.move)} ${over}, ${pct(a.diff)} against ${a.words} and ${pct(b.diff)} against equally volatile ${twin}.`,
    };
  if (screen.heldAs === 'fall')
    return {
      code: 'holds',
      text: `Holds up as a fall against both yardsticks: after the event ${watched} moved ${pct(screen.numbers.move)} ${over}, ${pct(a.diff)} against ${a.words} and ${pct(b.diff)} against equally volatile ${twin}.`,
    };
  const riseOne = side !== 'fall' && a.pass;
  const fallOne = side !== 'rise' && a.passFall === true;
  if (riseOne || fallOne) {
    const word = riseOne ? 'Better' : 'Worse';
    return {
      code: 'volatile',
      text: b.judged
        ? `${word} than other days (${pct(a.diff)} ${over}) but not than equally volatile ${twin} (${pct(b.diff)}), so this may just be a volatile time.`
        : `${word} than other days (${pct(a.diff)} ${over}), but equally volatile days can't be judged: ${b.unmatched} events found no match. It can't hold up.`,
    };
  }
  const tested =
    side === 'rise' ? '' : side === 'fall' ? ' (a fall was tested)' : ' (both sides were tested)';
  return {
    code: 'none',
    text: `No difference can be seen${tested}: after the event ${watched} moved ${pct(screen.numbers.move)} ${over}, ${pct(a.diff)} against ${a.words}, inside what ${screen.scorerVersion && screen.scorerVersion >= 2 ? 'shuffled stocks on the same days give' : 'shuffled dates give'}.`,
  };
}

/** Keeps only the bars inside the search period: a figure outside it is never read. */
export function keepPeriod(
  f: LabWatchedFigures,
  days: readonly string[],
  from: string,
  to: string,
): void {
  for (let t = 0; t < days.length; t++) {
    const d = days[t] as string;
    if (d < from || d > to) f.move[t] = NaN;
  }
}

/**
 * The basket of every stock: on each day of the calendar, the members' average of each figure;
 * its volatility is that of the members' average daily move. Section B is not worked out for it.
 */
export class LabBasket {
  private readonly n: number;
  private readonly W: number;
  private readonly sums: Record<'move' | 'cost' | 'fall' | 'spike' | 'ret', Float64Array>;
  private readonly cnts: Record<'move' | 'cost' | 'fall' | 'spike' | 'ret', Float64Array>;
  private readonly pathSum: Float64Array;
  private readonly pathCnt: Float64Array;
  private readonly hzSum: Float64Array;
  private readonly hzCnt: Float64Array;
  members = 0;

  constructor(
    readonly days: readonly string[],
    readonly window: number,
  ) {
    this.n = days.length;
    this.W = Math.min(window, PATH_MAX);
    const z = () => new Float64Array(this.n);
    this.sums = { move: z(), cost: z(), fall: z(), spike: z(), ret: z() };
    this.cnts = { move: z(), cost: z(), fall: z(), spike: z(), ret: z() };
    this.pathSum = new Float64Array(this.n * this.W);
    this.pathCnt = new Float64Array(this.n * this.W);
    this.hzSum = new Float64Array(this.n * LAB_EVENT_HORIZONS.length);
    this.hzCnt = new Float64Array(this.n * LAB_EVENT_HORIZONS.length);
  }

  /** One member's figures; `at(t)` is the calendar index of its bar t, or -1 when it isn't a member then. */
  add(f: LabWatchedFigures, at: (t: number) => number): void {
    this.members++;
    const H = LAB_EVENT_HORIZONS.length;
    for (let t = 0; t < f.move.length; t++) {
      const d = at(t);
      if (d < 0) continue;
      for (const k of ['move', 'cost', 'fall', 'spike', 'ret'] as const) {
        const x = f[k][t] as number;
        if (finite(x)) {
          this.sums[k][d] = (this.sums[k][d] as number) + x;
          this.cnts[k][d] = (this.cnts[k][d] as number) + 1;
        }
      }
      for (let k = 0; k < this.W; k++) {
        const x = f.path[t * this.W + k] as number;
        if (finite(x)) {
          this.pathSum[d * this.W + k] = (this.pathSum[d * this.W + k] as number) + x;
          this.pathCnt[d * this.W + k] = (this.pathCnt[d * this.W + k] as number) + 1;
        }
      }
      for (let h = 0; h < H; h++) {
        const x = f.horizon[t * H + h] as number;
        if (finite(x)) {
          this.hzSum[d * H + h] = (this.hzSum[d * H + h] as number) + x;
          this.hzCnt[d * H + h] = (this.hzCnt[d * H + h] as number) + 1;
        }
      }
    }
  }

  figures(): LabWatchedFigures {
    const div = (s: Float64Array, c: Float64Array) =>
      Float64Array.from(s, (x, i) => ((c[i] as number) > 0 ? x / (c[i] as number) : NaN));
    const ret = div(this.sums.ret, this.cnts.ret);
    const vol = new Float64Array(this.n).fill(NaN);
    for (let t = LAB_EVENT_VOL_BARS; t < this.n; t++) {
      const w = Array.from(ret.subarray(t - LAB_EVENT_VOL_BARS + 1, t + 1)).filter(finite);
      if (w.length < LAB_EVENT_VOL_BARS - 2) continue;
      const m = w.reduce((a, b) => a + b, 0) / w.length;
      vol[t] = Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / w.length);
    }
    return {
      move: div(this.sums.move, this.cnts.move),
      cost: div(this.sums.cost, this.cnts.cost),
      fall: div(this.sums.fall, this.cnts.fall),
      spike: div(this.sums.spike, this.cnts.spike),
      spikeBars: new Float64Array(this.n).fill(NaN),
      spikeFall: new Float64Array(this.n).fill(NaN),
      ret,
      vol,
      path: Float32Array.from(div(this.pathSum, this.pathCnt)),
      horizon: Float32Array.from(div(this.hzSum, this.hzCnt)),
      until: new Float32Array(this.n * 2 * LAB_EVENT_LEVELS.length).fill(NaN),
    };
  }
}
