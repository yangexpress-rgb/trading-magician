import type { MetricRef } from '../strategy/schema';
import { computeOwnColumn, rollingMean, type LabBarSeries } from './library';

/**
 * The ML feature store's per-stock features, set `ml_v1` (spec
 * docs/ml/ml_features_spec_v1.md §1–§4, ADR 0210). The companion works these
 * out per instrument from the lake's bars, the same way for stocks, sector
 * ETFs, SPY, QQQ and VIX; the Parquet job (`python -m lab.features`) adds the
 * cross-sectional parts: relative strength (§5), market regime (§6), ranks
 * (§7) and interactions (§8).
 *
 * Every column marked `app` equals the app's own metric with those params
 * (spec §0.5; packages/backtest lab-ml-parity.test.ts holds it at 1e-9).
 * The stored order is fixed per version: a change to any formula is a new
 * `ML_FEATURE_VERSION` (spec §10).
 */

export const ML_FEATURE_VERSION = 'ml_v1';

export interface MlColumn {
  key: string;
  /** Spec §1–§4 family prefix, or `aux` for a helper the Parquet job reads but does not export. */
  family: 'mom' | 'rev' | 'vol' | 'liq' | 'aux';
  plain: string;
  app?: MetricRef;
}

const rd = (lookbackDays: number, skipDays: number): MetricRef => ({
  metric: 'return_days',
  params: { lookbackDays, skipDays },
});

/** The stored columns of `ml_v1`, in order. */
export const ML_V1_COLUMNS: readonly MlColumn[] = [
  { key: 'mom_ret_21', family: 'mom', plain: 'close[t] / close[t-21] − 1', app: rd(21, 0) },
  { key: 'mom_ret_63', family: 'mom', plain: 'close[t] / close[t-63] − 1', app: rd(63, 0) },
  {
    key: 'mom_ret_126_21',
    family: 'mom',
    plain: 'close[t-21] / close[t-126] − 1',
    app: rd(105, 21),
  },
  {
    key: 'mom_ret_252_21',
    family: 'mom',
    plain: 'close[t-21] / close[t-252] − 1',
    app: rd(231, 21),
  },
  {
    key: 'mom_ma_dist_50',
    family: 'mom',
    plain: 'close / SMA50 − 1',
    app: { metric: 'ma_distance', params: { period: 50 } },
  },
  {
    key: 'mom_ma_dist_200',
    family: 'mom',
    plain: 'close / SMA200 − 1',
    app: { metric: 'ma_distance', params: { period: 200 } },
  },
  { key: 'mom_ma50_vs_200', family: 'mom', plain: 'SMA50 / SMA200 − 1' },
  {
    key: 'mom_ma200_slope_20',
    family: 'mom',
    plain: 'SMA200[t] / SMA200[t-20] − 1',
    app: { metric: 'ma_slope', params: { period: 200, bars: 20 } },
  },
  {
    key: 'mom_days_since_high_252',
    family: 'mom',
    plain: 'bars since the highest high of the last 252 bars (latest on a tie)',
    app: { metric: 'days_since_high', params: { window: 252 } },
  },
  { key: 'mom_dist_high_252', family: 'mom', plain: 'close / max(high, 252) − 1' },
  { key: 'mom_dist_low_252', family: 'mom', plain: 'close / min(low, 252) − 1' },
  { key: 'rev_ret_1', family: 'rev', plain: 'close[t] / close[t-1] − 1', app: rd(1, 0) },
  { key: 'rev_ret_5_1', family: 'rev', plain: 'close[t-1] / close[t-6] − 1', app: rd(5, 1) },
  { key: 'rev_ret_20_1', family: 'rev', plain: 'close[t-1] / close[t-21] − 1', app: rd(20, 1) },
  { key: 'rev_ret_60_1', family: 'rev', plain: 'close[t-1] / close[t-61] − 1', app: rd(60, 1) },
  {
    key: 'rev_rsi_2',
    family: 'rev',
    plain: "RSI(2), Wilder's smoothing",
    app: { metric: 'rsi', params: { period: 2, interval: '1d' } },
  },
  {
    key: 'rev_rsi_14',
    family: 'rev',
    plain: "RSI(14), Wilder's smoothing",
    app: { metric: 'rsi', params: { period: 14, interval: '1d' } },
  },
  {
    key: 'rev_ma_dist_5',
    family: 'rev',
    plain: 'close / SMA5 − 1',
    app: { metric: 'ma_distance', params: { period: 5 } },
  },
  {
    key: 'rev_down_streak',
    family: 'rev',
    plain: 'closes in a row below the prior close, ending at t',
  },
  { key: 'rev_gap_open', family: 'rev', plain: 'open[t] / close[t-1] − 1' },
  { key: 'rev_intraday_ret', family: 'rev', plain: 'close[t] / open[t] − 1' },
  {
    key: 'vol_20',
    family: 'vol',
    plain: 'stdev(daily returns, 20) × √252',
    app: { metric: 'volatility', params: { window: 20 } },
  },
  {
    key: 'vol_60',
    family: 'vol',
    plain: 'stdev(daily returns, 60) × √252',
    app: { metric: 'volatility', params: { window: 60 } },
  },
  { key: 'vol_ratio_20_60', family: 'vol', plain: 'vol_20 / vol_60' },
  {
    key: 'vol_atr_pct_14',
    family: 'vol',
    plain: 'ATR(14, Wilder) / close',
    app: { metric: 'atr_pct', params: { period: 14, interval: '1d' } },
  },
  { key: 'vol_beta_spy_120', family: 'vol', plain: 'cov(r, r_SPY, 120) / var(r_SPY, 120)' },
  {
    key: 'vol_idio_60',
    family: 'vol',
    plain: 'stdev of the residuals of r on r_SPY over 60 days (n − 2) × √252',
  },
  { key: 'vol_max_drop_60', family: 'vol', plain: 'lowest daily return of the last 60' },
  { key: 'vol_ret_1_z', family: 'vol', plain: 'rev_ret_1 / (vol_20 / √252)' },
  {
    key: 'liq_rel_vol_20',
    family: 'liq',
    plain: 'volume[t] / mean(volume, t-20..t-1)',
    app: { metric: 'relative_volume', params: { window: 20, basis: 'mean' } },
  },
  { key: 'liq_dollar_vol_20', family: 'liq', plain: 'ln(mean(raw close × raw volume, 20))' },
  { key: 'liq_updown_vol_20', family: 'liq', plain: 'volume on up days ÷ volume on down days, 20' },
  {
    key: 'liq_close_loc',
    family: 'liq',
    plain: '(close − low) / (high − low); NaN if high = low',
    app: { metric: 'close_location', params: {} },
  },
  { key: 'liq_close_loc_5', family: 'liq', plain: 'mean(close_loc, 5)' },
  { key: 'liq_amihud_20', family: 'liq', plain: 'mean(|r| / raw dollar volume, 20) × 1e9' },
  {
    key: 'aux_ret_5',
    family: 'aux',
    plain: 'close[t] / close[t-5] − 1 (rel_ret_5_sector, VIX 5-day change)',
  },
  { key: 'aux_ret_20', family: 'aux', plain: 'close[t] / close[t-20] − 1 (QQQ vs SPY)' },
  { key: 'aux_ma_dist_20', family: 'aux', plain: 'close / SMA20 − 1 (VIX against its average)' },
  { key: 'aux_close', family: 'aux', plain: 'the adjusted close (VIX level)' },
];

const SQRT_252 = Math.sqrt(252);

function nan(len: number): Float64Array {
  return new Float64Array(len).fill(NaN);
}

/** close[t-skip] / close[t-skip-n] − 1, as the app's return_days. */
function retDays(close: Float64Array, n: number, skip: number): Float64Array {
  const out = nan(close.length);
  for (let i = n + skip; i < close.length; i++) {
    const before = close[i - skip - n] as number;
    if (before > 0) out[i] = (close[i - skip] as number) / before - 1;
  }
  return out;
}

/** Returns bar to bar (NaN at the first bar). */
function barReturns(close: Float64Array): Float64Array {
  return retDays(close, 1, 0);
}

/**
 * Bars since the highest of the last `n` values (today included), the latest
 * day on a tie, as the app's days_since_high; NaN until n bars exist.
 */
export function barsSinceHigh(xs: Float64Array, n: number): Float64Array {
  const out = nan(xs.length);
  for (let i = n - 1; i < xs.length; i++) {
    let best = -Infinity;
    let at = -1;
    for (let k = i - n + 1; k <= i; k++) {
      const x = xs[k] as number;
      if (x >= best) {
        best = x;
        at = k;
      }
    }
    if (at >= 0) out[i] = i - at;
  }
  return out;
}

function windowMinMax(xs: Float64Array, n: number, max: boolean): Float64Array {
  const out = nan(xs.length);
  for (let i = n - 1; i < xs.length; i++) {
    let v = max ? -Infinity : Infinity;
    let ok = true;
    for (let k = i - n + 1; k <= i; k++) {
      const x = xs[k] as number;
      if (Number.isNaN(x)) {
        ok = false;
        break;
      }
      v = max ? Math.max(v, x) : Math.min(v, x);
    }
    if (ok) out[i] = v;
  }
  return out;
}

/**
 * SPY's return over the same bars as each of the stock's returns: SPY's close
 * on the stock's day ÷ SPY's close on the stock's previous bar's day − 1. NaN
 * where SPY has no bar on either day.
 */
export function alignedMarketReturns(
  days: readonly string[],
  market: { days: readonly string[]; close: Float64Array },
): Float64Array {
  const at = new Map(market.days.map((d, i) => [d, market.close[i] as number]));
  const out = nan(days.length);
  for (let i = 1; i < days.length; i++) {
    const a = at.get(days[i - 1] as string);
    const b = at.get(days[i] as string);
    if (a !== undefined && b !== undefined && a > 0) out[i] = b / a - 1;
  }
  return out;
}

/**
 * Every `ml_v1` column for one instrument's bars (columns × bars, in
 * `ML_V1_COLUMNS` order). `spy` is SPY's adjusted closes by day, for beta and
 * idiosyncratic volatility; without it those two are NaN.
 */
export function computeMlV1(
  s: LabBarSeries,
  spy?: { days: readonly string[]; close: Float64Array },
): Float64Array[] {
  const { close, open, high, low } = s;
  const len = close.length;
  const r = barReturns(close);
  const own = (family: string, params: Record<string, number>) =>
    computeOwnColumn(s, family, params);
  const sma50 = rollingMean(close, 50);
  const sma200 = rollingMean(close, 200);
  const cols = new Map<string, Float64Array>();
  const put = (key: string, v: Float64Array) => cols.set(key, v);

  put('mom_ret_21', retDays(close, 21, 0));
  put('mom_ret_63', retDays(close, 63, 0));
  put('mom_ret_126_21', retDays(close, 105, 21));
  put('mom_ret_252_21', retDays(close, 231, 21));
  put('mom_ma_dist_50', own('ma_dist', { n: 50 }));
  put('mom_ma_dist_200', own('ma_dist', { n: 200 }));
  {
    const v = nan(len);
    for (let i = 0; i < len; i++) {
      const a = sma50[i] as number;
      const b = sma200[i] as number;
      if (b > 0 && !Number.isNaN(a)) v[i] = a / b - 1;
    }
    put('mom_ma50_vs_200', v);
  }
  put('mom_ma200_slope_20', own('ma_slope', { n: 200, k: 20 }));
  put('mom_days_since_high_252', barsSinceHigh(high, 252));
  {
    const hi = windowMinMax(high, 252, true);
    const lo = windowMinMax(low, 252, false);
    const dh = nan(len);
    const dl = nan(len);
    for (let i = 0; i < len; i++) {
      const c = close[i] as number;
      const h = hi[i] as number;
      const l = lo[i] as number;
      if (h > 0) dh[i] = c / h - 1;
      if (l > 0) dl[i] = c / l - 1;
    }
    put('mom_dist_high_252', dh);
    put('mom_dist_low_252', dl);
  }

  put('rev_ret_1', r);
  put('rev_ret_5_1', retDays(close, 5, 1));
  put('rev_ret_20_1', retDays(close, 20, 1));
  put('rev_ret_60_1', retDays(close, 60, 1));
  put('rev_rsi_2', own('rsi', { n: 2 }));
  put('rev_rsi_14', own('rsi', { n: 14 }));
  put('rev_ma_dist_5', own('ma_dist', { n: 5 }));
  {
    const v = nan(len);
    let streak = 0;
    for (let i = 1; i < len; i++) {
      streak = (close[i] as number) < (close[i - 1] as number) ? streak + 1 : 0;
      v[i] = streak;
    }
    put('rev_down_streak', v);
  }
  put('rev_gap_open', own('gap', {}));
  {
    const v = nan(len);
    for (let i = 0; i < len; i++) {
      const o = open[i] as number;
      if (o > 0) v[i] = (close[i] as number) / o - 1;
    }
    put('rev_intraday_ret', v);
  }

  const vol20 = own('vol', { n: 20 });
  const vol60 = own('vol', { n: 60 });
  put('vol_20', vol20);
  put('vol_60', vol60);
  {
    const v = nan(len);
    for (let i = 0; i < len; i++) {
      const b = vol60[i] as number;
      if (b > 0) v[i] = (vol20[i] as number) / b;
    }
    put('vol_ratio_20_60', v);
  }
  put('vol_atr_pct_14', own('atr_pct', { n: 14 }));
  {
    const m = spy ? alignedMarketReturns(s.days, spy) : nan(len);
    const beta = nan(len);
    const idio = nan(len);
    const window = (i: number, n: number) => {
      // The n bar returns ending at i, all known, or null.
      if (i < n) return null;
      const xs: number[] = [];
      const ys: number[] = [];
      for (let k = i - n + 1; k <= i; k++) {
        const x = m[k] as number;
        const y = r[k] as number;
        if (Number.isNaN(x) || Number.isNaN(y)) return null;
        xs.push(x);
        ys.push(y);
      }
      return { xs, ys };
    };
    const fit = (xs: number[], ys: number[]) => {
      const n = xs.length;
      let mx = 0;
      let my = 0;
      for (let k = 0; k < n; k++) {
        mx += xs[k] as number;
        my += ys[k] as number;
      }
      mx /= n;
      my /= n;
      let sxx = 0;
      let sxy = 0;
      for (let k = 0; k < n; k++) {
        const dx = (xs[k] as number) - mx;
        sxx += dx * dx;
        sxy += dx * ((ys[k] as number) - my);
      }
      return { mx, my, sxx, sxy };
    };
    for (let i = 0; i < len; i++) {
      const w120 = window(i, 120);
      if (w120) {
        const f = fit(w120.xs, w120.ys);
        if (f.sxx > 0) beta[i] = f.sxy / f.sxx;
      }
      const w60 = window(i, 60);
      if (w60) {
        const f = fit(w60.xs, w60.ys);
        if (f.sxx > 0) {
          const b = f.sxy / f.sxx;
          const a = f.my - b * f.mx;
          let ss = 0;
          for (let k = 0; k < 60; k++) {
            const e = (w60.ys[k] as number) - a - b * (w60.xs[k] as number);
            ss += e * e;
          }
          idio[i] = Math.sqrt(ss / (60 - 2)) * SQRT_252;
        }
      }
    }
    put('vol_beta_spy_120', beta);
    put('vol_idio_60', idio);
  }
  put('vol_max_drop_60', windowMinMax(r, 60, false));
  {
    const v = nan(len);
    for (let i = 0; i < len; i++) {
      const sd = (vol20[i] as number) / SQRT_252;
      if (sd > 0) v[i] = (r[i] as number) / sd;
    }
    put('vol_ret_1_z', v);
  }

  put('liq_rel_vol_20', own('rel_vol', { n: 20 }));
  const dv = nan(len);
  for (let i = 0; i < len; i++) {
    const c = s.closeRaw[i] as number;
    const v = s.volumeRaw[i] as number;
    if (c > 0 && v >= 0) dv[i] = c * v;
  }
  {
    const m = rollingMean(dv, 20);
    const v = nan(len);
    for (let i = 0; i < len; i++) {
      const x = m[i] as number;
      if (x > 0) v[i] = Math.log(x);
    }
    put('liq_dollar_vol_20', v);
  }
  {
    const v = nan(len);
    for (let i = 20; i < len; i++) {
      let up = 0;
      let down = 0;
      for (let k = i - 19; k <= i; k++) {
        const d = (close[k] as number) - (close[k - 1] as number);
        if (d > 0) up += s.volume[k] as number;
        else if (d < 0) down += s.volume[k] as number;
      }
      if (down > 0) v[i] = up / down;
    }
    put('liq_updown_vol_20', v);
  }
  const loc = own('close_loc', {});
  put('liq_close_loc', loc);
  put('liq_close_loc_5', rollingMean(loc, 5));
  {
    const x = nan(len);
    for (let i = 0; i < len; i++) {
      const d = dv[i] as number;
      const ri = r[i] as number;
      if (d > 0 && !Number.isNaN(ri)) x[i] = Math.abs(ri) / d;
    }
    const m = rollingMean(x, 20);
    const v = nan(len);
    for (let i = 0; i < len; i++) {
      const y = m[i] as number;
      if (!Number.isNaN(y)) v[i] = y * 1e9;
    }
    put('liq_amihud_20', v);
  }

  put('aux_ret_5', retDays(close, 5, 0));
  put('aux_ret_20', retDays(close, 20, 0));
  put('aux_ma_dist_20', own('ma_dist', { n: 20 }));
  put('aux_close', Float64Array.from(close));

  return ML_V1_COLUMNS.map((c) => {
    const v = cols.get(c.key);
    if (!v) throw new Error(`ml_v1 column ${c.key} is not computed`);
    return v;
  });
}
