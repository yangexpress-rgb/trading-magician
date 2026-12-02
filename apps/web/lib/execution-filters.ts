import {
  PERFORMANCE_RANGES,
  rangeDates,
  rangeOf,
} from './performance-ranges';
import type { RuntimeShownStatus } from './order-text';
import { FILTER_PARAMS } from './order-filters';

/**
 * The Execution filter bar's own parameters beyond the order filters
 * (brief v0.3 §3.2). Like them, they live only in the address.
 */
export const BAR_PARAMS = {
  /** Strategies tab: one shown status (N462 vocabulary). */
  status: 'status',
  /** Strategies tab: the "Active today" preset. */
  active: 'active',
  /**
   * Orders tab: `all` once "All time" is chosen, `24h` for the rolling past
   * 24 hours (N501), the tab's default.
   */
  date: 'date',
} as const;

export const STRATEGY_STATUSES: { value: RuntimeShownStatus; label: string }[] = [
  { value: 'running', label: 'Running' },
  { value: 'awaiting_confirmation', label: 'Awaiting confirmation to start' },
  { value: 'paused', label: 'Paused' },
  { value: 'stopped', label: 'Stopped' },
];

export function strategyStatusOf(raw: string | null): RuntimeShownStatus | undefined {
  return STRATEGY_STATUSES.find((s) => s.value === raw)?.value;
}

/**
 * Whether the address names any filter. Without one, the Orders tab opens on
 * Today (brief O2); with one, the link is honoured exactly as given.
 */
export function hasLinkFilters(params: URLSearchParams): boolean {
  return [...Object.values(FILTER_PARAMS), ...Object.values(BAR_PARAMS)].some((p) => params.get(p));
}

/** Today's calendar date in a time zone, as YYYY-MM-DD (the profile's zone, brief §3.2). */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** A YYYY-MM-DD date moved by whole days. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Orders' date ranges (N493, N501): 24h 1W 1M 3M 6M YTD 1Y All in the tab row.
 * 24h is a rolling window, orders created in the past 24 hours (Yong, 2026-12-02:
 * sessions will soon run ~23 hours a day, so neither the calendar day nor the
 * session stays meaningful); it has no From/To and rides in the address as
 * `date=24h`. The others set From one calendar period back and leave To open;
 * All clears both. Performance keeps its own 1D (calendar day).
 */
export const DATE_PRESETS = [
  { id: '24h', label: '24h', title: 'Past 24 hours' },
  ...PERFORMANCE_RANGES.filter((r) => r.id !== '1d'),
] as const;
export type DatePreset = (typeof DATE_PRESETS)[number]['id'];

/** The past 24 hours' start, as an instant (N501). */
export function since24h(now: number = Date.now()): string {
  return new Date(now - 24 * 60 * 60 * 1000).toISOString();
}

/** The From/To a range stands for; 24h and All have neither. */
export function presetRange(preset: DatePreset, today: string): { from?: string; to?: string } {
  if (preset === '24h') return {};
  const { from } = rangeDates(preset, today);
  return from ? { from } : {};
}

/** Which calendar range a From/To matches, or `custom`. A To of today counts as open. */
export function presetOf(
  range: { from?: string | undefined; to?: string | undefined },
  today: string,
): DatePreset | 'custom' {
  if (range.to && range.to !== today) return 'custom';
  const r = rangeOf({ from: range.from }, today);
  return r && r !== '1d' ? r : 'custom';
}
