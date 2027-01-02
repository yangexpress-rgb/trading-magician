import {
  NEAR_MISS_SHARE,
  type GroupReturns,
  type GroupTraceRow,
  type SessionTraceRow,
  type TraceFeatures,
  type TraceStopKind,
} from '@tm/backtest';
import type { BacktestRunSummaryDto } from '@tm/contracts';

/**
 * Strategy Tune 1a (N997, ADR 0258): the words and figures the session-by-session view shows,
 * kept apart from the component so they can be tested.
 */

export const STOP_NAMES: Record<TraceStopKind, string> = {
  atr_stop: 'ATR stop',
  trailing_stop: 'Trailing stop',
  expected_move: 'Expected-move exit',
  strategy_trail: 'Strategy trailing stop (on equity)',
};

/** The New York calendar year of a row. */
export const rowYear = (r: { time: string }) =>
  new Date(r.time).toLocaleString('en-US', { timeZone: 'America/New_York', year: 'numeric' });

/** The years a trace covers, oldest first. */
export function traceYears(rows: readonly { time: string }[]): string[] {
  return [...new Set(rows.map(rowYear))];
}

/** The stop kinds that appear anywhere in a trace, in a fixed order. */
export function stopKinds(rows: readonly SessionTraceRow[]): TraceStopKind[] {
  const seen = new Set(rows.flatMap((r) => (r.stops ?? []).map((s) => s.kind)));
  return (Object.keys(STOP_NAMES) as TraceStopKind[]).filter((k) => seen.has(k));
}

/** Entry check ids in the order the first checked row has them. */
export function entryCheckIds(rows: readonly SessionTraceRow[]): string[] {
  const ids: string[] = [];
  for (const r of rows)
    for (const c of r.entry?.checks ?? []) if (!ids.includes(c.id)) ids.push(c.id);
  return ids;
}

/** A share as a signed percent: 0.0123 → "+1.23%". */
export function sharePct(share: number | null | undefined, places = 2): string {
  if (share === null || share === undefined) return '—';
  const v = share * 100;
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(places)}%`;
}

/** A percent as signed text: 1.5 → "+1.50%". */
export function pct(v: number | null | undefined, places = 2): string {
  if (v === null || v === undefined) return '—';
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(places)}%`;
}

/**
 * How many back tests this strategy has had, and over how many different rule versions: the
 * count the view shows beside the chart (v3 §1), until slice 2a's tries ledger counts tries.
 */
export function backtestCounts(runs: readonly BacktestRunSummaryDto[] | null | undefined): {
  runs: number;
  versions: number;
} {
  const done = (runs ?? []).filter((r) => r.status === 'completed');
  return { runs: done.length, versions: new Set(done.map((r) => r.definitionHash)).size };
}

/**
 * The closest an Entry check came to flipping on a row: the smallest |distance| among its
 * checks, with the check's id. Null when none was measured.
 */
export function closestCheck(
  row: SessionTraceRow,
): { id: string; dist: number; truth: boolean | null } | null {
  let best: { id: string; dist: number; truth: boolean | null } | null = null;
  for (const c of row.entry?.checks ?? []) {
    if (c.dist === null) continue;
    if (!best || Math.abs(c.dist) < Math.abs(best.dist))
      best = { id: c.id, dist: c.dist, truth: c.truth };
  }
  return best;
}

/** The nearest stop on a held row: the smallest room, as a share of the value it reads. */
export function nearestStop(row: SessionTraceRow): { kind: TraceStopKind; dist: number } | null {
  let best: { kind: TraceStopKind; dist: number } | null = null;
  for (const s of row.stops ?? []) {
    if (s.dist === null) continue;
    if (!best || s.dist < best.dist) best = { kind: s.kind, dist: s.dist };
  }
  return best;
}

/** The sessions Entry was true but did not fire, and why, counted by outcome. */
export function entryOutcomes(rows: readonly SessionTraceRow[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) {
    if (!r.entry) continue;
    const key = r.entry.outcome ?? (r.entry.truth === true ? 'true' : 'not_true');
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

/** What each group of a traced group run is called in its table (N998). */
export const GROUP_NAMES: Record<GroupReturns['key'], string> = {
  entered: 'Entered',
  notFunded: 'Met, not funded',
  near: `Near misses (one check within ${NEAR_MISS_SHARE * 100}%)`,
  passed: 'Passed Enter when',
  checked: 'All checked',
};

/** The line under the group table on the features the Studio joined (N998). */
export function featuresLine(f: TraceFeatures | undefined): string {
  if (!f) return 'Pattern Lab features are joined only when the run goes to the Mac Studio.';
  if (f.note) return f.note;
  const all = f.joined + f.missing;
  const day =
    f.day === 'previous'
      ? 'the session before each decision, as the check ran before the close'
      : 'the close each decision read';
  return `Pattern Lab features (library v${f.version}, ${f.columns.length} columns) joined by lab instrument id for ${f.joined.toLocaleString()} of ${all.toLocaleString()} names listed, from ${day}; ${f.missing.toLocaleString()} have none stored.`;
}

/** A traced group row's short story for the table: what happened to the group that session. */
export function groupRowNote(r: GroupTraceRow): string {
  const parts: string[] = [];
  if (r.entered?.length) parts.push(`entered ${r.entered.map((n) => n.symbol).join(', ')}`);
  if (r.notFunded?.length) parts.push(`not funded ${r.notFunded.map((n) => n.symbol).join(', ')}`);
  if (r.fills?.some((f) => f.phase !== 'entry'))
    parts.push(
      `sold ${[...new Set(r.fills.filter((f) => f.phase !== 'entry').map((f) => f.symbol))].join(', ')}`,
    );
  return parts.join('; ') || '—';
}
