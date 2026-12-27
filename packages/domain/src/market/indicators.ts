import Decimal from 'decimal.js';
import { getIndicator, resolveIndicatorParams } from '../strategy/catalog';
import { barField, type Bar } from './bars';
import type { MarketField } from '../strategy/catalog';

/**
 * Indicator series over consecutive bars (Design v1.0 §6.4). Each returns one
 * value per input bar, `undefined` until enough history exists. Only bars at
 * or before an index contribute to its value, so no indicator can look ahead.
 */
export type IndicatorValues = (Decimal | undefined)[];

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);

export function sma(xs: readonly Decimal[], n: number): IndicatorValues {
  const out: IndicatorValues = [];
  let sum = ZERO;
  xs.forEach((x, i) => {
    sum = sum.plus(x);
    const old = xs[i - n];
    if (old) sum = sum.minus(old);
    out.push(i >= n - 1 ? sum.div(n) : undefined);
  });
  return out;
}

/** Exponential average seeded with the simple average of the first `n` values. */
export function ema(xs: readonly Decimal[], n: number): IndicatorValues {
  const alpha = new Decimal(2).div(n + 1);
  const seed = sma(xs, n);
  const out: IndicatorValues = [];
  let prev: Decimal | undefined;
  xs.forEach((x, i) => {
    if (i < n - 1) out.push(undefined);
    else if (i === n - 1) out.push((prev = seed[i]));
    else
      out.push(
        (prev = x
          .minus(prev ?? x)
          .times(alpha)
          .plus(prev ?? x)),
      );
  });
  return out;
}

/** Wilder's smoothing: the first value is a simple average, then (prev·(n−1) + x)/n. */
function wilder(xs: readonly Decimal[], n: number, firstIndex: number): IndicatorValues {
  const out: IndicatorValues = xs.map(() => undefined);
  if (xs.length <= firstIndex + n - 1) return out;
  let avg = xs
    .slice(firstIndex, firstIndex + n)
    .reduce((a, b) => a.plus(b), ZERO)
    .div(n);
  out[firstIndex + n - 1] = avg;
  for (let i = firstIndex + n; i < xs.length; i++) {
    avg = avg
      .times(n - 1)
      .plus(xs[i] ?? ZERO)
      .div(n);
    out[i] = avg;
  }
  return out;
}

/** Relative strength index with Wilder's smoothing; 50 when prices did not move. */
export function rsi(xs: readonly Decimal[], n: number): IndicatorValues {
  const gains = xs.map((x, i) => (i === 0 ? ZERO : Decimal.max(x.minus(xs[i - 1] ?? x), 0)));
  const losses = xs.map((x, i) => (i === 0 ? ZERO : Decimal.max((xs[i - 1] ?? x).minus(x), 0)));
  const g = wilder(gains, n, 1);
  const l = wilder(losses, n, 1);
  return xs.map((_, i) => {
    const gain = g[i];
    const loss = l[i];
    if (gain === undefined || loss === undefined) return undefined;
    if (loss.isZero()) return gain.isZero() ? new Decimal(50) : HUNDRED;
    return HUNDRED.minus(HUNDRED.div(gain.div(loss).plus(1)));
  });
}

/** Average true range with Wilder's smoothing. */
export function atr(bars: readonly Bar[], n: number): IndicatorValues {
  const tr = bars.map((b, i) => {
    const prev = bars[i - 1];
    if (!prev) return b.high.minus(b.low);
    return Decimal.max(
      b.high.minus(b.low),
      b.high.minus(prev.close).abs(),
      b.low.minus(prev.close).abs(),
    );
  });
  return wilder(tr, n, 1);
}

/** Bollinger band from the simple average and the population standard deviation. */
export function bollinger(
  xs: readonly Decimal[],
  n: number,
  k: number,
  band: 'upper' | 'middle' | 'lower',
): IndicatorValues {
  const mid = sma(xs, n);
  return xs.map((_, i) => {
    const m = mid[i];
    if (m === undefined) return undefined;
    if (band === 'middle') return m;
    const window = xs.slice(i - n + 1, i + 1);
    const variance = window.reduce((a, x) => a.plus(x.minus(m).pow(2)), ZERO).div(n);
    const width = variance.sqrt().times(k);
    return band === 'upper' ? m.plus(width) : m.minus(width);
  });
}

function rolling(xs: readonly Decimal[], n: number, pick: 'max' | 'min'): IndicatorValues {
  return xs.map((_, i) => (i < n - 1 ? undefined : Decimal[pick](...xs.slice(i - n + 1, i + 1))));
}

export const highest = (xs: readonly Decimal[], n: number) => rolling(xs, n, 'max');
export const lowest = (xs: readonly Decimal[], n: number) => rolling(xs, n, 'min');

/** The highest value from the first loaded bar up to each bar, the current one included (N383). */
export function highestEver(xs: readonly Decimal[]): IndicatorValues {
  let best: Decimal | undefined;
  return xs.map((x) => (best = best === undefined || x.gt(best) ? x : best));
}

/**
 * Bars since the lowest (or highest) value of the last `n` bars, the current
 * bar included: 0 when the current bar is the extreme. Ties go to the most
 * recent bar. One pass with a monotonic queue, so a 252-bar window over
 * years of daily bars stays cheap (52-week low and high, N290).
 */
export function barsSinceExtreme(
  xs: readonly Decimal[],
  n: number,
  pick: 'max' | 'min',
): IndicatorValues {
  const out: IndicatorValues = [];
  // Indices whose values strictly improve from back to front; the front is the extreme.
  const queue: number[] = [];
  let head = 0;
  const beaten = (older: Decimal, x: Decimal) => (pick === 'min' ? older.gte(x) : older.lte(x));
  xs.forEach((x, i) => {
    while (queue.length > head && beaten(xs[queue[queue.length - 1] as number] as Decimal, x))
      queue.pop();
    queue.push(i);
    while ((queue[head] as number) <= i - n) head++;
    out.push(i < n - 1 ? undefined : new Decimal(i - (queue[head] as number)));
  });
  return out;
}

/** `ema()` over a series that is undefined at the start (a composed series): the defined tail is smoothed and the gap kept. */
function emaOfSeries(xs: IndicatorValues, n: number): IndicatorValues {
  const start = xs.findIndex((x) => x !== undefined);
  if (start < 0) return xs.map(() => undefined);
  const tail = xs.slice(start);
  // Composed series here never have gaps once they start.
  if (tail.some((x) => x === undefined)) throw new Error('emaOfSeries: gap in series');
  return [...xs.slice(0, start).map(() => undefined), ...ema(tail as Decimal[], n)];
}

/** Wilder-form smoothing of a series that starts later (`wilder()` from its first defined value). */
function wilderOfSeries(xs: IndicatorValues, n: number): IndicatorValues {
  const start = xs.findIndex((x) => x !== undefined);
  if (start < 0) return xs.map(() => undefined);
  return wilder(
    xs.map((x) => x ?? ZERO),
    n,
    start,
  );
}

/**
 * Slope of the double-smoothed close (Zhikong brief v0.1 §2, N628), per mille
 * per bar: D = EMA(EMA(close, n), n) with the library `ema()`, value
 * 1000 × (D − D one bar earlier) / D one bar earlier.
 */
export function doubleEmaSlope(xs: readonly Decimal[], n: number): IndicatorValues {
  const d = emaOfSeries(ema(xs, n), n);
  return d.map((now, i) => {
    const before = d[i - 1];
    if (now === undefined || before === undefined || before.isZero()) return undefined;
    return now.minus(before).div(before).times(1000);
  });
}

/**
 * The stochastic trend line (Zhikong brief v0.1 §3, N629): RSV over the last
 * `window` bars (0 when the high equals the low), K = SMA(RSV, k, 1),
 * D = SMA(K, d, 1) (TongDaXin SMA with M = 1, the `wilder()` recursion,
 * seeded as the library seeds it), J = 3K − 2D, value EMA(J, smooth).
 */
export function stochasticTrend(
  bars: readonly Bar[],
  window: number,
  k: number,
  d: number,
  smooth: number,
): IndicatorValues {
  const hi = highest(
    bars.map((b) => b.high),
    window,
  );
  const lo = lowest(
    bars.map((b) => b.low),
    window,
  );
  const rsv: IndicatorValues = bars.map((b, i) => {
    const h = hi[i];
    const l = lo[i];
    if (h === undefined || l === undefined) return undefined;
    if (h.eq(l)) return ZERO;
    return b.close.minus(l).div(h.minus(l)).times(HUNDRED);
  });
  const kLine = wilderOfSeries(rsv, k);
  const dLine = wilderOfSeries(kLine, d);
  const j: IndicatorValues = kLine.map((kv, i) => {
    const dv = dLine[i];
    return kv === undefined || dv === undefined ? undefined : kv.times(3).minus(dv.times(2));
  });
  return emaOfSeries(j, smooth);
}

/** Percentage change over `n` bars. */
export function roc(xs: readonly Decimal[], n: number): IndicatorValues {
  return xs.map((x, i) => {
    const base = xs[i - n];
    if (base === undefined || base.isZero()) return undefined;
    return x.div(base).minus(1).times(HUNDRED);
  });
}

/** The longest streak `streak()` counts; longer runs read as this, so a back test and a paper run agree (N920). */
export const STREAK_MAX_BARS = 100;

/**
 * Consecutive-bar streak (streak brief 2026-12-27, N920): at each bar, how
 * many bars in a row, ending with it, closed in `direction` by at least
 * `minPct` percent from the previous bar's close. A bar counts toward an up
 * streak when close > prevClose and close ≥ prevClose × (1 + minPct/100), and
 * toward a down streak when close < prevClose and close ≤ prevClose × (1 −
 * minPct/100); a flat bar counts toward neither and breaks both, and a bar
 * too small for minPct breaks the streak even if it moved the right way. It
 * counts bars, not time: a weekend, holiday or missing bar is simply not
 * there. The first bar has no previous close, so it has no value; after it
 * the value is a count (0 when the bar breaks the streak), at most
 * STREAK_MAX_BARS. Nothing here knows the bar size, so the same code reads
 * daily, hourly or 1-minute bars.
 */
export function streak(
  closes: readonly Decimal[],
  direction: 'up' | 'down',
  minPct: number,
): IndicatorValues {
  const step = new Decimal(minPct).div(100);
  const up = direction === 'up';
  let run = 0;
  return closes.map((close, i) => {
    const prev = closes[i - 1];
    if (prev === undefined) return undefined;
    const counts = up
      ? close.gt(prev) && close.gte(prev.times(new Decimal(1).plus(step)))
      : close.lt(prev) && close.lte(prev.times(new Decimal(1).minus(step)));
    run = counts ? Math.min(run + 1, STREAK_MAX_BARS) : 0;
    return new Decimal(run);
  });
}

/**
 * Values of a catalog indicator over bars. `field` is the input series for
 * indicators that read one (ATR uses whole bars). Throws for an unknown name,
 * which validation rules out before a back test starts.
 */
export function indicatorSeries(
  name: string,
  params: Record<string, number | string>,
  bars: readonly Bar[],
  field: MarketField,
): IndicatorValues {
  const spec = getIndicator(name);
  if (!spec) throw new Error(`Unknown indicator ${name}`);
  const p = resolveIndicatorParams(spec, params);
  const n = Number(p.period);
  const xs = bars.map((b) => barField(b, field));
  switch (name) {
    case 'SMA':
      return sma(xs, n);
    case 'EMA':
      return ema(xs, n);
    case 'RSI':
      return rsi(xs, n);
    case 'ATR':
      return atr(bars, n);
    case 'BBANDS':
      return bollinger(xs, n, Number(p.stdDev), p.band as 'upper' | 'middle' | 'lower');
    case 'HIGHEST':
      return highest(xs, n);
    case 'LOWEST':
      return lowest(xs, n);
    case 'HIGHEST_EVER':
      return highestEver(xs);
    case 'ROC':
      return roc(xs, n);
    case 'LOWEST_AGO':
      return barsSinceExtreme(xs, n, 'min');
    case 'HIGHEST_AGO':
      return barsSinceExtreme(xs, n, 'max');
    case 'DEMA_SLOPE':
      return doubleEmaSlope(xs, n);
    case 'STREAK':
      return streak(
        bars.map((b) => b.close),
        p.direction === 'up' ? 'up' : 'down',
        Number(p.minPct),
      );
    case 'STOCH_TREND':
      return stochasticTrend(bars, Number(p.window), Number(p.k), Number(p.d), Number(p.smooth));
    default:
      throw new Error(`No implementation for indicator ${name}`);
  }
}
