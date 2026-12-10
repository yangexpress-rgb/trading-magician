import type { RuntimeSummaryDto } from '@tm/contracts';
import { nyDate, type StrategyCategory } from '@tm/domain';
import { runtimeShownStatus, type RuntimeShownStatus } from './order-text';

/**
 * The "Strategies in execution" list on Orders (N304, renamed N415): one row per run, every
 * column header sorts (N303) and filters. These are the filters, kept apart
 * from the page so they can be tested on their own.
 */

export type RuntimeView = 'list' | 'cards';
export const RUNTIME_VIEW_KEY = 'tm.orders.runtimeView';

/** Reads the remembered view; the list unless the cards were chosen. */
export function parseRuntimeView(saved: string | null | undefined): RuntimeView {
  return saved === 'cards' ? 'cards' : 'list';
}

export const RANGE_KEYS = [
  'completedToday',
  'active',
  'rejectedToday',
  'todayPnl',
  'completed',
  'rejected',
  'entering',
  'pnl',
  'winRate',
] as const;
export type RangeKey = (typeof RANGE_KEYS)[number];

export const PERIODS = [
  { value: '1d', label: 'Last 24 hours', ms: 86_400_000 },
  { value: '7d', label: 'Last 7 days', ms: 7 * 86_400_000 },
  { value: '30d', label: 'Last 30 days', ms: 30 * 86_400_000 },
  { value: 'older', label: 'Over 30 days ago', ms: 30 * 86_400_000 },
] as const;
export type Period = '' | (typeof PERIODS)[number]['value'];
/** The Last entry column can also ask for runs that have not entered yet. */
export type EntryPeriod = Period | 'none';

export interface RuntimeListFilters {
  number: string;
  strategy: string;
  /** A shown status (N462): Awaiting confirmation to start is told apart from Running. */
  status: '' | RuntimeShownStatus;
  started: Period;
  lastEntry: EntryPeriod;
  ranges: Record<RangeKey, { min: string; max: string }>;
  /** The quick filters beside List and Cards (N415): a type, and today's and overall results. */
  type: '' | StrategyCategory;
  activeToday: boolean;
  profitableToday: boolean;
  profitable: boolean;
}

export function emptyRuntimeFilters(): RuntimeListFilters {
  return {
    number: '',
    strategy: '',
    status: '',
    started: '',
    lastEntry: '',
    ranges: Object.fromEntries(RANGE_KEYS.map((k) => [k, { min: '', max: '' }])) as Record<
      RangeKey,
      { min: string; max: string }
    >,
    type: '',
    activeToday: false,
    profitableToday: false,
    profitable: false,
  };
}

/** How many filters are set. */
export function countRuntimeFilters(f: RuntimeListFilters): number {
  let n = 0;
  if (f.number.trim()) n++;
  if (f.strategy.trim()) n++;
  if (f.status) n++;
  if (f.started) n++;
  if (f.lastEntry) n++;
  for (const k of RANGE_KEYS) if (f.ranges[k].min.trim() || f.ranges[k].max.trim()) n++;
  return n + countQuickFilters(f);
}

/** How many quick filters are on (N415). */
export function countQuickFilters(f: RuntimeListFilters): number {
  return [f.type !== '', f.activeToday, f.profitableToday, f.profitable].filter(Boolean).length;
}

/**
 * Active today (N415): it holds a position, or completed, was rejected or
 * entered in today's session.
 */
export function activeToday(r: RuntimeSummaryDto, todaySession: string): boolean {
  return (
    r.cycles.active > 0 ||
    r.completedToday > 0 ||
    r.rejectedToday > 0 ||
    (r.lastEntryAt !== null && nyDate(r.lastEntryAt) === todaySession)
  );
}

/** Whether a run passes the quick filters that are on (N415); the cards use these alone. */
export function matchesQuick(
  r: RuntimeSummaryDto,
  f: RuntimeListFilters,
  todaySession: string,
): boolean {
  if (f.type && r.category !== f.type) return false;
  if (f.activeToday && !activeToday(r, todaySession)) return false;
  // Profitable today: today's return (realized and unrealized) above zero.
  if (f.profitableToday && !(Number(r.today.pnl) > 0)) return false;
  // Profitable: realized P/L over every run of the strategy above zero (N677).
  if (f.profitable && !(Number(r.allRuns.realizedPnl) > 0)) return false;
  return true;
}

/**
 * Share of the strategy's completed cycles that closed with a gain, in percent, over
 * every run it has had (N677), as its execution page's Results card has it; null before any.
 */
export function winRate(r: RuntimeSummaryDto): number | null {
  // A state machine is measured by its stays: no win rate (brief v0.2 §3.5).
  if (r.machine) return null;
  const { completed, wins } = r.allRuns;
  return completed > 0 ? (wins / completed) * 100 : null;
}

/** A column's number for a run, for the range filters. */
export function rangeValue(r: RuntimeSummaryDto, key: RangeKey): number | null {
  switch (key) {
    case 'completedToday':
      return r.completedToday;
    case 'rejectedToday':
      return r.rejectedToday;
    case 'todayPnl':
      return Number(r.today.pnl);
    // Completed and Rejected count every run of the strategy (N677).
    case 'completed':
    case 'rejected':
      return r.allRuns[key];
    case 'active':
    case 'entering':
      return r.cycles[key];
    case 'pnl':
      return Number(r.allRuns.realizedPnl);
    case 'winRate':
      return winRate(r);
  }
}

/** A typed bound: "$1,200", "-5", "40%" all read; empty is no bound; null if unreadable. */
export function parseBound(text: string): number | null | undefined {
  const t = text
    .trim()
    .replace(/[$,%\s]/g, '')
    .replace(/^−/, '-');
  if (t === '') return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function inPeriod(iso: string | null, period: EntryPeriod, now: number): boolean {
  if (!period) return true;
  if (period === 'none') return iso === null;
  if (iso === null) return false;
  const age = now - Date.parse(iso);
  const p = PERIODS.find((x) => x.value === period);
  if (!p) return true;
  return period === 'older' ? age > p.ms : age <= p.ms;
}

/** Whether a run passes every filter that is set. */
export function matchesRuntime(
  r: RuntimeSummaryDto,
  f: RuntimeListFilters,
  now: number = Date.now(),
  todaySession: string = nyDate(new Date(now)),
): boolean {
  if (!matchesQuick(r, f, todaySession)) return false;
  const number = f.number.trim().toLowerCase();
  if (number && !(r.strategyNumber ?? '').toLowerCase().includes(number)) return false;
  const name = f.strategy.trim().toLowerCase();
  if (name && !r.strategyName.toLowerCase().includes(name)) return false;
  if (f.status && runtimeShownStatus(r) !== f.status) return false;
  if (!inPeriod(r.startedAt, f.started, now)) return false;
  if (!inPeriod(r.lastEntryAt, f.lastEntry, now)) return false;
  for (const k of RANGE_KEYS) {
    const min = parseBound(f.ranges[k].min);
    const max = parseBound(f.ranges[k].max);
    // An unreadable bound is ignored, so a half-typed "-" never empties the list.
    if (typeof min !== 'number' && typeof max !== 'number') continue;
    const v = rangeValue(r, k);
    if (v === null) return false;
    if (typeof min === 'number' && v < min) return false;
    if (typeof max === 'number' && v > max) return false;
  }
  return true;
}

/** Strategy cards sort by Gain %, highest first; runs without one go last (N544). */
export function byGainDesc(a: RuntimeSummaryDto, b: RuntimeSummaryDto): number {
  const ga = a.gainPct === null ? -Infinity : Number(a.gainPct);
  const gb = b.gainPct === null ? -Infinity : Number(b.gainPct);
  if (ga === gb) return 0;
  return gb > ga ? 1 : -1;
}
