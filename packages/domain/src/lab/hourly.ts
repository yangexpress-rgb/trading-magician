import { LAB_MARKET, LAB_RANKED, labColumns, type LabColumn } from './library';

/**
 * Pattern Lab's columns on hourly bars (N913, period `1h` of the common design N898).
 *
 * - The daily library's own families, counted in hourly bars of regular hours (n = 7 is about a
 *   day): `ret[n=1]` here is the last hour.
 * - `hour`, the bar of the day (1 = 9:30–10:00 … 7 = 15:00–16:00), and `since_open`, the move
 *   since today's first open.
 * - Some of the stock's daily features as at yesterday's close (`day:…`): known before the first
 *   hour, so nothing looks ahead.
 * - The ranked families, ranked across the members at each hour, and the market context: SPY and
 *   QQQ in hours, VIX (no hourly trades) as at yesterday's close.
 *
 * The keys name hourly columns only within a run whose period is `1h`; the stored manifest
 * (`lab.column_manifest_1h`) keeps them in this order.
 */

/** Daily own features carried into every hour of the next day, as at the close before. */
export const LAB_HOURLY_DAILY: readonly string[] = [
  'ret[n=1]',
  'ret[n=5]',
  'ret[n=20]',
  'ret[n=60]',
  'ma_dist[n=50]',
  'ma_dist[n=200]',
  'vol[n=20]',
  'rel_vol[n=20]',
  'dollar_vol[n=20]',
  'rsi[n=14]',
  'drawdown[n=252]',
  'range_pos[n=252]',
];

/** The market symbol read from its daily closes, as at yesterday's close. */
export const LAB_HOURLY_DAILY_MARKET: readonly string[] = ['VIX'];

/** A period of bars within the day (N913, N915, N916). */
export type LabIntradayPeriod = '1h' | '5m' | '1m';

const INTRADAY = {
  '1h': {
    bars: 'hourly bars',
    that: 'that hour',
    slotKey: 'hour',
    slotLabel: 'Hour of the day (1 = 9:30–10:00)',
  },
  '5m': {
    bars: '5-minute bars',
    that: 'that 5-minute bar',
    slotKey: 'bar',
    slotLabel: '5-minute bar of the day (1 = 9:30–9:35, 78 = 15:55–16:00)',
  },
  '1m': {
    bars: '1-minute bars',
    that: 'that minute',
    slotKey: 'minute',
    slotLabel: 'Minute of the day (1 = 9:30, 390 = 15:59)',
  },
} as const;

/** The hourly columns, in their fixed stored order. */
export function labHourlyColumns(): LabColumn[] {
  return labIntradayColumns('1h');
}

/**
 * The columns of a period within the day, in their fixed stored order: the same layout on hourly
 * and on 5-minute bars, the bar of the day named for its size (`hour`, `bar`).
 */
export function labIntradayColumns(period: LabIntradayPeriod): LabColumn[] {
  const p = INTRADAY[period];
  const daily = labColumns();
  const own = daily.filter((c) => c.kind === 'own');
  const byKey = new Map(own.map((c) => [c.key, c]));
  const out: LabColumn[] = own.map((c) => ({ ...c, label: `${c.label}, in ${p.bars}` }));
  out.push(
    {
      key: p.slotKey,
      family: p.slotKey,
      kind: 'own',
      params: {},
      label: p.slotLabel,
    },
    {
      key: 'since_open',
      family: 'since_open',
      kind: 'own',
      params: {},
      label: "Move since today's open",
    },
  );
  for (const key of LAB_HOURLY_DAILY) {
    const c = byKey.get(key);
    if (!c) throw new Error(`Carried daily feature ${key} is not in the library`);
    out.push({
      key: `day:${key}`,
      family: c.family,
      kind: 'own',
      params: c.params,
      label: `${c.label}, daily, at yesterday's close`,
    });
  }
  for (const key of LAB_RANKED) {
    const c = byKey.get(key) as LabColumn;
    out.push({
      key: `xrank:${key}`,
      family: c.family,
      kind: 'rank',
      params: c.params,
      label: `${c.label}, in ${p.bars}, ranked across the universe ${p.that}`,
    });
  }
  for (const m of LAB_MARKET) {
    const c = byKey.get(m.feature);
    const daily = LAB_HOURLY_DAILY_MARKET.includes(m.symbol);
    out.push({
      key: `mkt:${m.symbol}:${m.feature}`,
      family: c?.family ?? m.feature,
      kind: 'market',
      params: c?.params ?? {},
      label: `${m.symbol}: ${c?.label ?? 'level'}${daily ? ", daily, at yesterday's close" : `, in ${p.bars}`}`,
    });
  }
  return out;
}

/**
 * The two hourly-only columns for one stock's hourly bars (pure): the bar of the day, 1 to 7, and
 * the move from the day's first open to this bar's close.
 */
export function hourlyExtras(s: {
  days: readonly string[];
  slot: ArrayLike<number>;
  open: Float64Array;
  close: Float64Array;
}): { hour: Float64Array; sinceOpen: Float64Array } {
  const n = s.close.length;
  const hour = new Float64Array(n);
  const sinceOpen = new Float64Array(n).fill(NaN);
  let dayOpen = NaN;
  for (let i = 0; i < n; i++) {
    if (i === 0 || s.days[i] !== s.days[i - 1]) dayOpen = s.open[i] as number;
    hour[i] = (s.slot[i] as number) + 1;
    const c = s.close[i] as number;
    if (dayOpen > 0 && Number.isFinite(c)) sinceOpen[i] = c / dayOpen - 1;
  }
  return { hour, sinceOpen };
}

/**
 * For each hourly bar's day, the index of the last daily row strictly before it, or -1 (pure):
 * what a bar may know of the daily series. Both lists are in order.
 */
export function priorDayIndex(
  hourDays: readonly string[],
  dailyDays: readonly string[],
): Int32Array {
  const out = new Int32Array(hourDays.length);
  let j = -1;
  for (let i = 0; i < hourDays.length; i++) {
    const d = hourDays[i] as string;
    while (j + 1 < dailyDays.length && (dailyDays[j + 1] as string) < d) j++;
    out[i] = j;
  }
  return out;
}

/** The form's defaults on hourly bars (N914 plan): about a day forward, +2% / −1% over two days. */
export const LAB_HOURLY_DEFAULTS = {
  triple_barrier: { targetPct: 2, stopPct: 1, sessions: 14 },
  forward_return: { sessions: 7 },
  spike: { movePct: 2, bars: 7 },
} as const;

/**
 * The form's defaults on 5-minute bars (N915): about an hour forward, +1% / −0.5% over half a day,
 * +1% within an hour.
 */
export const LAB_5M_DEFAULTS = {
  triple_barrier: { targetPct: 1, stopPct: 0.5, sessions: 39 },
  forward_return: { sessions: 12 },
  spike: { movePct: 1, bars: 12 },
} as const;

/**
 * The form's defaults on 1-minute bars (N916): half an hour forward, +0.5% / −0.25% over an hour,
 * +0.5% within half an hour.
 */
export const LAB_1M_DEFAULTS = {
  triple_barrier: { targetPct: 0.5, stopPct: 0.25, sessions: 60 },
  forward_return: { sessions: 30 },
  spike: { movePct: 0.5, bars: 30 },
} as const;

/** 1-minute runs (N916) cover only the most traded members of each year. */
export const LAB_1M_STOCKS = 100;
