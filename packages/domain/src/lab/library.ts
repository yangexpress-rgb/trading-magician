import type { MetricRef } from '../strategy/schema';

/**
 * Pattern Lab's feature library (requirements v0.1 §4, N739, ADR 0205).
 *
 * A feature is one number per instrument per bar, worked out from that bar and
 * the bars before it only (D1). Features are grouped in families; a family
 * registers its parameter grid, so the discovery engine chooses among
 * parameters instead of a person picking one (F1). Parameters are counted in
 * bars, never in days or months, so the same definitions run on 1-minute bars
 * once those are in the data lake (D3).
 *
 * Wherever the app already has the measure, the family names the registry
 * metric and the params it maps to (`app`): the Lab computes it with fast
 * floating-point code, and a parity check holds that code to the app's own
 * Decimal computation (F4), so a rule distilled from a Lab feature means the
 * same thing in a strategy. Families without an app measure say so; the
 * graduation step (P2) can use them only once the app has the primitive.
 *
 * The library is versioned: a column's position in a stored row is fixed by
 * `LAB_LIBRARY_VERSION`. Adding a family is a new version (F3); a run records
 * the version it read (E7).
 */

export const LAB_LIBRARY_VERSION = 1;

/** One day's (or one bar's) adjusted bars, plus raw close and volume, for one instrument. */
export interface LabBarSeries {
  /** Bar labels in order: the NYSE date for daily bars. */
  days: readonly string[];
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  /** Split- and dividend-adjusted, as the app's registry metrics read (F4). */
  close: Float64Array;
  volume: Float64Array;
  /** Unadjusted, for price levels and dollar volume; NaN where unknown. */
  closeRaw: Float64Array;
  volumeRaw: Float64Array;
}

export type LabFamilyKind = 'own' | 'rank' | 'market';

export interface LabFamily {
  id: string;
  kind: LabFamilyKind;
  label: string;
  /** One plain line: what the number is. */
  plain: string;
  /** The parameter grid, in bars. Empty for a family with no parameter. */
  grid: readonly Record<string, number>[];
  /** The app's registry metric this family equals, with its params (F4), if any. */
  app?: (p: Record<string, number>) => MetricRef;
}

export interface LabColumn {
  /** e.g. `ret[n=5]`, `xrank:ret[n=20]`, `mkt:SPY:ma_dist[n=200]`. */
  key: string;
  family: string;
  kind: LabFamilyKind;
  params: Record<string, number>;
  label: string;
  /** The app metric it equals, when there is one. */
  app?: MetricRef;
}

const ns = (...xs: number[]) => xs.map((n) => ({ n }));

/** Per-instrument families (time series of one instrument's own bars). */
export const LAB_OWN_FAMILIES: readonly LabFamily[] = [
  {
    id: 'ret',
    kind: 'own',
    label: 'Return over n bars',
    plain: 'Close ÷ close n bars earlier − 1 (adjusted)',
    grid: ns(1, 2, 3, 5, 10, 20, 40, 60, 126, 252),
    app: ({ n }) =>
      n === 126 || n === 252
        ? {
            metric: 'return',
            params: { lookbackMonths: String((n as number) / 21), skipMonths: '0' },
          }
        : { metric: 'return_days', params: { lookbackDays: n as number, skipDays: 0 } },
  },
  {
    id: 'ma_dist',
    kind: 'own',
    label: 'Distance from the n-bar average',
    plain: 'Close ÷ simple average of the last n closes − 1',
    grid: ns(5, 10, 20, 50, 100, 200),
    app: ({ n }) => ({ metric: 'ma_distance', params: { period: n as number } }),
  },
  {
    id: 'ma_slope',
    kind: 'own',
    label: 'Slope of the n-bar average over k bars',
    plain: 'Simple average now ÷ the same average k bars earlier − 1',
    grid: [10, 20, 50, 200].flatMap((n) => [1, 5, 20].map((k) => ({ n, k }))),
    app: ({ n, k }) => ({ metric: 'ma_slope', params: { period: n as number, bars: k as number } }),
  },
  {
    id: 'vol',
    kind: 'own',
    label: 'Realized volatility over n bars',
    plain: 'Sample standard deviation of the last n bar returns × √252',
    grid: ns(5, 10, 20, 60, 120),
    app: ({ n }) => ({ metric: 'volatility', params: { window: n as number } }),
  },
  {
    id: 'range_vol',
    kind: 'own',
    label: 'Range-based volatility over n bars',
    plain: 'Parkinson estimate from the last n high/low ranges × √252',
    grid: ns(5, 20, 60),
  },
  {
    id: 'atr_pct',
    kind: 'own',
    label: 'Average true range as % of price',
    plain: "Wilder's ATR over n bars ÷ close",
    grid: ns(5, 14, 20),
    app: ({ n }) => ({ metric: 'atr_pct', params: { period: n as number, interval: '1d' } }),
  },
  {
    id: 'day_range',
    kind: 'own',
    label: "The bar's range",
    plain: '(High − low) ÷ close of the bar',
    grid: [{}],
  },
  {
    id: 'rel_vol',
    kind: 'own',
    label: 'Relative volume against n bars',
    plain: "The bar's volume ÷ the average volume of the n bars before it",
    grid: ns(5, 10, 20, 50, 100),
    app: ({ n }) => ({
      metric: 'relative_volume',
      params: { window: n as number, basis: 'mean' },
    }),
  },
  {
    id: 'dollar_vol',
    kind: 'own',
    label: 'Dollar volume over n bars',
    plain: 'log10 of the average raw close × raw volume of the last n bars',
    grid: ns(5, 20, 60),
  },
  {
    id: 'rsi',
    kind: 'own',
    label: 'RSI over n bars',
    plain: "Relative strength index with Wilder's smoothing, 0 to 100",
    grid: ns(2, 3, 5, 9, 14, 21),
    app: ({ n }) => ({ metric: 'rsi', params: { period: n as number, interval: '1d' } }),
  },
  {
    id: 'gap',
    kind: 'own',
    label: 'Opening gap',
    plain: 'Open ÷ previous close − 1',
    grid: [{}],
  },
  {
    id: 'close_loc',
    kind: 'own',
    label: "Close location in the bar's range",
    plain: '(Close − low) ÷ (high − low): 0 at the low, 1 at the high',
    grid: [{}],
    app: () => ({ metric: 'close_location', params: {} }),
  },
  {
    id: 'range_pos',
    kind: 'own',
    label: 'Position in the n-bar range',
    plain: '(Close − lowest low) ÷ (highest high − lowest low) over the last n bars',
    grid: ns(5, 20, 60, 252),
  },
  {
    id: 'drawdown',
    kind: 'own',
    label: 'Drawdown from the n-bar high close',
    plain: 'Close ÷ highest close of the last n bars − 1',
    grid: ns(20, 60, 252),
    app: ({ n }) => ({ metric: 'ath_drawdown', params: { window: n as number } }),
  },
  {
    id: 'price',
    kind: 'own',
    label: 'Price level',
    plain: 'log10 of the raw close',
    grid: [{}],
  },
];

/** Own features also ranked across the universe that bar (0 = lowest, 1 = highest). */
export const LAB_RANKED: readonly string[] = [
  'ret[n=5]',
  'ret[n=20]',
  'ret[n=60]',
  'ret[n=252]',
  'ma_dist[n=50]',
  'ma_dist[n=200]',
  'vol[n=20]',
  'rel_vol[n=20]',
  'rsi[n=14]',
  'dollar_vol[n=20]',
  'drawdown[n=252]',
];

/** Market context: the same value for every instrument on a bar. */
export const LAB_MARKET_SYMBOLS = ['SPY', 'QQQ', 'VIX'] as const;
export type LabMarketSymbol = (typeof LAB_MARKET_SYMBOLS)[number];
export const LAB_MARKET: readonly { symbol: LabMarketSymbol; feature: string }[] = [
  { symbol: 'SPY', feature: 'ret[n=5]' },
  { symbol: 'SPY', feature: 'ret[n=20]' },
  { symbol: 'SPY', feature: 'ma_dist[n=50]' },
  { symbol: 'SPY', feature: 'ma_dist[n=200]' },
  { symbol: 'SPY', feature: 'vol[n=20]' },
  { symbol: 'QQQ', feature: 'ma_dist[n=200]' },
  { symbol: 'QQQ', feature: 'ret[n=20]' },
  { symbol: 'VIX', feature: 'level' },
  { symbol: 'VIX', feature: 'ret[n=5]' },
];

export function columnKey(family: string, params: Record<string, number>): string {
  const p = Object.entries(params)
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
  return p ? `${family}[${p}]` : family;
}

function paramText(params: Record<string, number>): string {
  const p = Object.entries(params).map(([k, v]) => `${k} ${v}`);
  return p.length ? ` (${p.join(', ')})` : '';
}

/** The library's columns, in their fixed stored order. */
export function labColumns(): LabColumn[] {
  const out: LabColumn[] = [];
  for (const f of LAB_OWN_FAMILIES)
    for (const params of f.grid)
      out.push({
        key: columnKey(f.id, params),
        family: f.id,
        kind: 'own',
        params,
        label: `${f.label}${paramText(params)}`,
        ...(f.app ? { app: f.app(params) } : {}),
      });
  const own = new Map(out.map((c) => [c.key, c]));
  for (const key of LAB_RANKED) {
    const c = own.get(key);
    if (!c) throw new Error(`Ranked feature ${key} is not in the library`);
    out.push({
      key: `xrank:${key}`,
      family: c.family,
      kind: 'rank',
      params: c.params,
      label: `${c.label}, ranked across the universe`,
    });
  }
  for (const m of LAB_MARKET) {
    const c = own.get(m.feature);
    out.push({
      key: `mkt:${m.symbol}:${m.feature}`,
      family: c?.family ?? m.feature,
      kind: 'market',
      params: c?.params ?? {},
      label: `${m.symbol}: ${c?.label ?? 'level'}`,
      ...(c?.app ? { app: c.app } : {}),
    });
  }
  return out;
}

/* ---------- Computation (fast, floating point) ---------- */

const SQRT_252 = Math.sqrt(252);

function nan(len: number): Float64Array {
  return new Float64Array(len).fill(NaN);
}

/** Simple average of the last n values ending at each bar (NaN until n exist or if any is NaN). */
export function rollingMean(xs: Float64Array, n: number): Float64Array {
  const out = nan(xs.length);
  let sum = 0;
  let bad = 0;
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i] as number;
    if (Number.isNaN(x)) bad++;
    else sum += x;
    if (i >= n) {
      const old = xs[i - n] as number;
      if (Number.isNaN(old)) bad--;
      else sum -= old;
    }
    if (i >= n - 1 && bad === 0) out[i] = sum / n;
  }
  return out;
}

/** Wilder's smoothing as the app's `wilder()`: seeded at `first + n − 1` with a simple average. */
function wilder(xs: Float64Array, n: number, first: number): Float64Array {
  const out = nan(xs.length);
  if (xs.length <= first + n - 1) return out;
  let avg = 0;
  for (let i = first; i < first + n; i++) avg += xs[i] as number;
  avg /= n;
  out[first + n - 1] = avg;
  for (let i = first + n; i < xs.length; i++) {
    avg = (avg * (n - 1) + (xs[i] as number)) / n;
    out[i] = avg;
  }
  return out;
}

function rsi(close: Float64Array, n: number): Float64Array {
  const len = close.length;
  const gains = new Float64Array(len);
  const losses = new Float64Array(len);
  for (let i = 1; i < len; i++) {
    const d = (close[i] as number) - (close[i - 1] as number);
    gains[i] = Math.max(d, 0);
    losses[i] = Math.max(-d, 0);
  }
  const g = wilder(gains, n, 1);
  const l = wilder(losses, n, 1);
  const out = nan(len);
  for (let i = 0; i < len; i++) {
    const gain = g[i] as number;
    const loss = l[i] as number;
    if (Number.isNaN(gain) || Number.isNaN(loss)) continue;
    out[i] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (gain / loss + 1);
  }
  return out;
}

function atr(s: LabBarSeries, n: number): Float64Array {
  const len = s.close.length;
  const tr = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    const h = s.high[i] as number;
    const l = s.low[i] as number;
    if (i === 0) tr[i] = h - l;
    else {
      const pc = s.close[i - 1] as number;
      tr[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    }
  }
  return wilder(tr, n, 1);
}

function windowExtreme(xs: Float64Array, n: number, max: boolean): Float64Array {
  // Monotonic deque: O(len).
  const out = nan(xs.length);
  const q: number[] = [];
  let head = 0;
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i] as number;
    while (q.length > head) {
      const last = xs[q[q.length - 1] as number] as number;
      if (max ? last <= x : last >= x) q.pop();
      else break;
    }
    q.push(i);
    if ((q[head] as number) <= i - n) head++;
    if (i >= n - 1) out[i] = xs[q[head] as number] as number;
  }
  return out;
}

/** The values of one own-family column for every bar of a series. */
export function computeOwnColumn(
  s: LabBarSeries,
  family: string,
  params: Record<string, number>,
): Float64Array {
  const { close } = s;
  const len = close.length;
  const out = nan(len);
  const n = params.n ?? 0;
  switch (family) {
    case 'ret':
      for (let i = n; i < len; i++) {
        const before = close[i - n] as number;
        if (before > 0) out[i] = (close[i] as number) / before - 1;
      }
      return out;
    case 'ma_dist': {
      const avg = rollingMean(close, n);
      for (let i = 0; i < len; i++) {
        const a = avg[i] as number;
        if (a !== 0 && !Number.isNaN(a)) out[i] = (close[i] as number) / a - 1;
      }
      return out;
    }
    case 'ma_slope': {
      const k = params.k ?? 1;
      const avg = rollingMean(close, n);
      for (let i = k; i < len; i++) {
        const before = avg[i - k] as number;
        if (before > 0) out[i] = (avg[i] as number) / before - 1;
      }
      return out;
    }
    case 'vol': {
      const r = nan(len);
      for (let i = 1; i < len; i++) {
        const before = close[i - 1] as number;
        if (before > 0) r[i] = (close[i] as number) / before - 1;
      }
      for (let i = n; i < len; i++) {
        let mean = 0;
        let ok = true;
        for (let k = i - n + 1; k <= i; k++) {
          const x = r[k] as number;
          if (Number.isNaN(x)) ok = false;
          mean += x;
        }
        if (!ok || n < 2) continue;
        mean /= n;
        let ss = 0;
        for (let k = i - n + 1; k <= i; k++) ss += ((r[k] as number) - mean) ** 2;
        out[i] = Math.sqrt(ss / (n - 1)) * SQRT_252;
      }
      return out;
    }
    case 'range_vol': {
      const x = nan(len);
      for (let i = 0; i < len; i++) {
        const h = s.high[i] as number;
        const l = s.low[i] as number;
        if (h > 0 && l > 0 && h >= l) x[i] = Math.log(h / l) ** 2;
      }
      const m = rollingMean(x, n);
      const c = 1 / (4 * Math.LN2);
      for (let i = 0; i < len; i++) {
        const v = m[i] as number;
        if (!Number.isNaN(v)) out[i] = Math.sqrt(c * v) * SQRT_252;
      }
      return out;
    }
    case 'atr_pct': {
      const a = atr(s, n);
      for (let i = 0; i < len; i++) {
        const c = close[i] as number;
        const v = a[i] as number;
        if (c > 0 && !Number.isNaN(v)) out[i] = v / c;
      }
      return out;
    }
    case 'day_range':
      for (let i = 0; i < len; i++) {
        const c = close[i] as number;
        if (c > 0) out[i] = ((s.high[i] as number) - (s.low[i] as number)) / c;
      }
      return out;
    case 'rel_vol':
      // The bar's volume over the mean of the n bars before it (the bar itself left out).
      for (let i = n; i < len; i++) {
        let sum = 0;
        for (let k = i - n; k < i; k++) sum += s.volume[k] as number;
        const today = s.volume[i] as number;
        if (sum > 0 && today >= 0) out[i] = today / (sum / n);
      }
      return out;
    case 'dollar_vol': {
      const dv = nan(len);
      for (let i = 0; i < len; i++) {
        const c = s.closeRaw[i] as number;
        const v = s.volumeRaw[i] as number;
        if (c > 0 && v >= 0) dv[i] = c * v;
      }
      const m = rollingMean(dv, n);
      for (let i = 0; i < len; i++) {
        const v = m[i] as number;
        if (v > 0) out[i] = Math.log10(v);
      }
      return out;
    }
    case 'rsi':
      return rsi(close, n);
    case 'gap':
      for (let i = 1; i < len; i++) {
        const before = close[i - 1] as number;
        if (before > 0) out[i] = (s.open[i] as number) / before - 1;
      }
      return out;
    case 'close_loc':
      for (let i = 0; i < len; i++) {
        const h = s.high[i] as number;
        const l = s.low[i] as number;
        if (h > l) out[i] = ((close[i] as number) - l) / (h - l);
      }
      return out;
    case 'range_pos': {
      const hi = windowExtreme(s.high, n, true);
      const lo = windowExtreme(s.low, n, false);
      for (let i = 0; i < len; i++) {
        const h = hi[i] as number;
        const l = lo[i] as number;
        if (h > l) out[i] = ((close[i] as number) - l) / (h - l);
      }
      return out;
    }
    case 'drawdown': {
      const hi = windowExtreme(close, n, true);
      for (let i = 0; i < len; i++) {
        const h = hi[i] as number;
        if (h > 0) out[i] = (close[i] as number) / h - 1;
      }
      return out;
    }
    case 'price':
      for (let i = 0; i < len; i++) {
        const c = s.closeRaw[i] as number;
        if (c > 0) out[i] = Math.log10(c);
      }
      return out;
    default:
      throw new Error(`Unknown feature family ${family}`);
  }
}

/** Every own-family column for a series, in library order (columns × bars). */
export function computeOwnFeatures(s: LabBarSeries, columns = labColumns()): Float64Array[] {
  return columns
    .filter((c) => c.kind === 'own')
    .map((c) => computeOwnColumn(s, c.family, c.params));
}

/**
 * Percentile ranks of one bar's values across the universe: the lowest gets
 * 0, the highest 1, ties share their average position; NaN stays NaN. With
 * fewer than `minCount` known values every rank is NaN (too few to rank).
 */
export function crossRanks(values: readonly number[], minCount = 20): number[] {
  const known = values
    .map((v, i) => [v, i] as const)
    .filter(([v]) => !Number.isNaN(v))
    .sort((a, b) => a[0] - b[0]);
  const out = values.map(() => NaN);
  if (known.length < minCount) return out;
  const last = known.length - 1;
  for (let i = 0; i < known.length;) {
    let j = i;
    while (j + 1 < known.length && known[j + 1]?.[0] === known[i]?.[0]) j++;
    const pos = (i + j) / 2 / last;
    for (let k = i; k <= j; k++) out[known[k]?.[1] as number] = pos;
    i = j + 1;
  }
  return out;
}

/**
 * A market-context series' value on each day: the latest known value on or
 * before that day (a day the index did not publish reads its last close, as
 * the app's market view does for indicator-only instruments).
 */
export function alignAsOf(
  days: readonly string[],
  source: { days: readonly string[]; values: Float64Array },
): Float64Array {
  const out = nan(days.length);
  let j = -1;
  for (let i = 0; i < days.length; i++) {
    const d = days[i] as string;
    while (j + 1 < source.days.length && (source.days[j + 1] as string) <= d) j++;
    let k = j;
    while (k >= 0 && Number.isNaN(source.values[k] as number)) k--;
    if (k >= 0) out[i] = source.values[k] as number;
  }
  return out;
}

/** A market symbol's context columns over its own bars (VIX has closes only). */
export function marketColumn(s: LabBarSeries, feature: string): Float64Array {
  if (feature === 'level') return Float64Array.from(s.close);
  const m = /^([a-z_]+)\[(.*)\]$/.exec(feature);
  if (!m) throw new Error(`Bad market feature ${feature}`);
  const params = Object.fromEntries(
    (m[2] as string).split(',').map((kv) => {
      const [k, v] = kv.split('=');
      return [k as string, Number(v)];
    }),
  );
  return computeOwnColumn(s, m[1] as string, params);
}

/** Converts a column of numbers for storage: NaN and infinities become null. */
export function finiteOrNull(x: number): number | null {
  return Number.isFinite(x) ? x : null;
}
