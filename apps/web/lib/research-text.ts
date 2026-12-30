import { TWO_DECIMALS, PCT_DECIMALS } from '@tm/domain';
import type { ChartBar } from '@tm/contracts';
import {
  formatDateTime,
  type ChartInterval,
  type ChartRange,
  type DisplayPreferences,
} from '@tm/domain';

/** Quantitative Research wording and chart arithmetic (ADR 0029). */

export const RANGE_LABELS: Record<ChartRange, string> = {
  '1d': '1D',
  '1w': '1W',
  '1m': '1M',
  '3m': '3M',
  '6m': '6M',
  '1y': '1Y',
  '5y': '5Y',
  '10y': '10Y',
};

export const RANGE_NAMES: Record<ChartRange, string> = {
  '1d': '1 day',
  '1w': '1 week',
  '1m': '1 month',
  '3m': '3 months',
  '6m': '6 months',
  '1y': '1 year',
  '5y': '5 years',
  '10y': '10 years',
};

export const INTERVAL_LABELS: Record<ChartInterval, string> = {
  '1m': '1 min',
  '5m': '5 min',
  '1h': 'Hourly',
  '1d': 'Daily',
};

const INTERVAL_NAMES: Record<ChartInterval, string> = {
  '1m': '1-minute',
  '5m': '5-minute',
  '1h': 'hourly',
  '1d': 'daily',
};

/** Why a kind of bar is greyed out for some ranges. */
export const INTERVAL_LIMITS: Record<ChartInterval, string> = {
  '1m': '1-minute bars are available for ranges up to 1 week',
  '5m': '5-minute bars are available for ranges up to 1 month',
  '1h': 'Hourly bars are available for ranges up to 1 year',
  '1d': 'Daily bars start at 1 week; a day uses 1-minute, 5-minute or hourly bars',
};

export interface Bar {
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export const toBars = (rows: readonly ChartBar[]): Bar[] =>
  rows.map(([t, open, high, low, close, volume]) => ({ t, open, high, low, close, volume }));

export interface ChartSummary {
  last: number;
  first: number;
  change: number;
  changePct: number | null;
  high: number;
  low: number;
  lastAt: number;
}

/** Change over the shown range is measured from the first bar's open. */
export function summarize(bars: readonly Bar[]): ChartSummary | null {
  const first = bars[0];
  const last = bars.at(-1);
  if (!first || !last) return null;
  let high = -Infinity;
  let low = Infinity;
  for (const b of bars) {
    if (b.high > high) high = b.high;
    if (b.low < low) low = b.low;
  }
  const change = last.close - first.open;
  return {
    last: last.close,
    first: first.open,
    change,
    changePct: first.open === 0 ? null : (change / first.open) * 100,
    high,
    low,
    lastAt: last.t,
  };
}

/**
 * Round axis values covering [min, max]: about `count` steps of 1, 2 or 5
 * times a power of ten, starting at or below min and ending at or above max.
 */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (min === max) {
    const pad = Math.abs(min) * 0.01 || 1;
    min -= pad;
    max += pad;
  }
  const raw = (max - min) / Math.max(1, count);
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw) ?? 10 * power;
  const start = Math.floor(min / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= max + step * 1e-9; v += step) ticks.push(Number(v.toFixed(10)));
  const top = ticks.at(-1) ?? start;
  if (top < max) ticks.push(Number((top + step).toFixed(10)));
  return ticks;
}

const NY = 'America/New_York';
const dayFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: NY,
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});
const monthFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: NY,
  month: 'short',
  year: 'numeric',
});
const shortDayFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: NY,
  month: 'short',
  day: 'numeric',
});
/** Charts drawn before the page passes the person's own zone read in the profile default. */
const NY_PREFS: DisplayPreferences = { timeZone: NY, locale: 'en-US' };

/**
 * A bar's time as shown in the readout: a daily bar's session date, or an
 * intraday bar's day and time in the Profile time zone, zone named (N676).
 */
export function formatBarTime(
  t: number,
  interval: ChartInterval,
  prefs: DisplayPreferences = NY_PREFS,
): string {
  return interval === '1d'
    ? dayFmt.format(t)
    : formatDateTime(t, prefs, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
}

/**
 * A short axis label, coarser for longer ranges. Session dates stay New York
 * dates; a 1D chart's times are in the Profile zone, named once in the readout.
 */
export function formatAxisTime(
  t: number,
  range: ChartRange,
  prefs: DisplayPreferences = NY_PREFS,
): string {
  if (range === '1d')
    return new Intl.DateTimeFormat(prefs.locale, {
      timeZone: prefs.timeZone,
      hour: 'numeric',
      minute: '2-digit',
    }).format(t);
  return range === '1y' || range === '5y' ? monthFmt.format(t) : shortDayFmt.format(t);
}

/** About `count` evenly spaced bar indexes for time labels, first and last included. */
export function timeTickIndexes(length: number, count = 6): number[] {
  if (length <= 0) return [];
  if (length <= count) return Array.from({ length }, (_, i) => i);
  const step = (length - 1) / (count - 1);
  return Array.from({ length: count }, (_, i) => Math.round(i * step));
}

export function formatPrice(value: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

export function formatVolume(value: number): string {
  return new Intl.NumberFormat('en-US', { notation: 'compact', ...TWO_DECIMALS }).format(value);
}

export function formatChange(change: number, pct: number | null): string {
  const sign = change > 0 ? '+' : change < 0 ? '−' : '';
  const money = formatPrice(Math.abs(change));
  const percent =
    pct === null ? '' : ` (${sign}${Math.abs(pct).toLocaleString('en-US', PCT_DECIMALS)}%)`;
  return `${sign}${money}${percent}`;
}

/** One sentence that says what the chart shows, for screen readers. */
export function describeChart(
  symbol: string,
  bars: readonly Bar[],
  range: ChartRange,
  interval: ChartInterval,
  /** The person scrolled or zoomed (N197): name the bars' own dates instead of the range. */
  moved = false,
  prefs: DisplayPreferences = NY_PREFS,
): string {
  const s = summarize(bars);
  const first = bars[0];
  if (!s || !first) return `${symbol}: no prices in this range.`;
  const dir = s.change > 0 ? 'up' : s.change < 0 ? 'down' : 'unchanged';
  const span = moved
    ? `from ${formatBarTime(first.t, interval, prefs)} to ${formatBarTime(s.lastAt, interval, prefs)}`
    : `over ${RANGE_NAMES[range]}`;
  return (
    `${symbol}, ${INTERVAL_NAMES[interval]} prices ${span}: ` +
    `${dir} ${formatChange(s.change, s.changePct).replace(/^[+−]/, '')}, last ${formatPrice(s.last)}, ` +
    `high ${formatPrice(s.high)}, low ${formatPrice(s.low)}, ${bars.length} bars.`
  );
}
