import {
  PERFORMANCE_RANGES,
  rangeDates,
  rangeOf,
  type PerformanceRange,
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
  /** Orders tab: `all` once "All time" is chosen, so the Today default stays off. */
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
 * Orders' date ranges (N493): the same 1D 1W 1M 3M 6M YTD 1Y All buttons as
 * Performance › Results (N491), in the tab row. Each sets From one period back and
 * leaves To open, so the range runs to now; All clears both.
 */
export const DATE_PRESETS = PERFORMANCE_RANGES;
export type DatePreset = PerformanceRange;

/** The From/To a range stands for; All has neither. */
export function presetRange(preset: DatePreset, today: string): { from?: string; to?: string } {
  const { from } = rangeDates(preset, today);
  return from ? { from } : {};
}

/** Which range a From/To matches, or `custom`. A To of today counts as open. */
export function presetOf(
  range: { from?: string | undefined; to?: string | undefined },
  today: string,
): DatePreset | 'custom' {
  if (range.to && range.to !== today) return 'custom';
  return rangeOf({ from: range.from }, today) ?? 'custom';
}
