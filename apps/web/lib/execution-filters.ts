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

export const DATE_PRESETS = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'last7', label: 'Last 7 days' },
  { id: 'all', label: 'All time' },
] as const;
export type DatePreset = (typeof DATE_PRESETS)[number]['id'];

/** The From/To a preset stands for; All time has neither. */
export function presetRange(preset: DatePreset, today: string): { from?: string; to?: string } {
  if (preset === 'today') return { from: today, to: today };
  if (preset === 'yesterday') {
    const y = addDays(today, -1);
    return { from: y, to: y };
  }
  if (preset === 'last7') return { from: addDays(today, -6), to: today };
  return {};
}

/** Which preset a From/To matches, or `custom`. */
export function presetOf(
  range: { from?: string | undefined; to?: string | undefined },
  today: string,
): DatePreset | 'custom' {
  for (const p of DATE_PRESETS) {
    const r = presetRange(p.id, today);
    if ((r.from ?? '') === (range.from ?? '') && (r.to ?? '') === (range.to ?? '')) return p.id;
  }
  return 'custom';
}
