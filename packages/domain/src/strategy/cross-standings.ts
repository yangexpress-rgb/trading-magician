import { nyDate } from '../market/calendar';
import { crossSection } from '../patterns/standings';
import {
  CONTEXT_INSTRUMENT_ID,
  evaluateExpr,
  withContext,
  type CrossRead,
  type SeriesResolver,
} from './evaluate';
import { dailyClose } from './metrics';
import { CROSS_STANDINGS, type MetricExpr, type StrategyDefinition } from './schema';
import { walkComparisons } from './tree';

/**
 * The standings pass (N441, ADR 0130 Phase 2): a metric's quintile across a
 * group's members on the day, exactly as the pattern miner forms its cross
 * atoms. One pass per Entry check, shared by the back tester and the paper
 * worker, so both see the same quintiles (A4).
 *
 * - The distribution is every member that day with a known value, before
 *   the filter or any other condition: the miner ranks the whole universe.
 * - A member without a bar on the day (its latest daily bar is older than
 *   the day's) is unknown, as the miner has no row for it that day.
 * - Values are float32; fewer than 50 known, nobody is placed (unknown).
 */

export type CrossStandings = ReadonlyMap<string, ReadonlyMap<string, CrossRead>>;

/** The key one quintile metric is computed under: its metric, parameters and offset. */
export const crossKey = (e: MetricExpr) =>
  `${e.metric}|${JSON.stringify(e.params)}|${e.offset ?? 0}`;

/** The quintile metrics a definition reads in Enter when and its group's filter. */
export function crossStandingMetrics(def: StrategyDefinition): MetricExpr[] {
  const trees = [def.entry.condition];
  if (def.trade.kind === 'group' && def.trade.filter) trees.push(def.trade.filter);
  const out = new Map<string, MetricExpr>();
  for (const tree of trees)
    for (const c of walkComparisons(tree))
      if (CROSS_STANDINGS.includes(c.operator) && c.left.kind === 'metric')
        out.set(crossKey(c.left), { ...c.left, instrumentId: CONTEXT_INSTRUMENT_ID });
  return [...out.values()];
}

/** Each quintile metric's cross-section across `members` as `view` stands now. */
export function computeCrossStandings(
  metrics: readonly MetricExpr[],
  members: readonly string[],
  view: SeriesResolver,
): CrossStandings {
  const out = new Map<string, Map<string, CrossRead>>();
  if (metrics.length === 0 || members.length === 0) return out;
  // The day: the latest daily bar any member has. Members whose bar is older have no row today.
  const dayOf = (id: string) => {
    const at = view.barEnd?.(dailyClose(id), 0);
    return at === undefined ? undefined : nyDate(new Date(at));
  };
  const days = view.barEnd ? members.map(dayOf) : undefined;
  const today = days?.reduce<string | undefined>((m, d) => (d && (!m || d > m) ? d : m), undefined);
  for (const e of metrics) {
    const values = members.map((id, i) => {
      if (days && days[i] !== today) return undefined;
      const v = evaluateExpr({ ...e, instrumentId: id }, withContext(view, id))?.toNumber();
      return v !== undefined && Number.isFinite(v) ? v : undefined;
    });
    const section = crossSection(values);
    const reads = new Map<string, CrossRead>();
    section.places.forEach((p, i) => {
      if (!p) return;
      reads.set(members[i] as string, {
        ...p,
        value: Math.fround(values[i] as number),
        known: section.known,
        topFrom: section.topFrom ?? null,
        bottomBelow: section.bottomBelow ?? null,
      });
    });
    out.set(crossKey(e), reads);
  }
  return out;
}

/** `r`, answering quintiles from a pass. Everything else is read through to `r`. */
export function withCrossStandings(r: SeriesResolver, table: CrossStandings): SeriesResolver {
  const out: SeriesResolver = {
    value: (e, k) => r.value(e, k),
    isStale: (e) => r.isStale(e),
    crossStanding: (e) => {
      const id = e.instrumentId === CONTEXT_INSTRUMENT_ID ? r.contextInstrumentId : e.instrumentId;
      return id ? table.get(crossKey(e))?.get(id) : undefined;
    },
  };
  const methods = [
    'position',
    'fundamental',
    'valueAt',
    'option',
    'event',
    'ml',
    'barEnd',
    'session',
  ] as const;
  for (const m of methods) {
    const f = r[m] as ((...a: unknown[]) => unknown) | undefined;
    if (f) (out as unknown as Record<string, unknown>)[m] = f.bind(r);
  }
  if (r.standingMemo) out.standingMemo = r.standingMemo;
  if (r.contextInstrumentId) out.contextInstrumentId = r.contextInstrumentId;
  return out;
}

/** The pass for a definition's group on the day, wrapped around `view`; `view` itself when it reads none. */
export function groupStandingsView(
  def: StrategyDefinition,
  members: readonly string[],
  view: SeriesResolver,
): SeriesResolver {
  const metrics = crossStandingMetrics(def);
  return metrics.length === 0
    ? view
    : withCrossStandings(view, computeCrossStandings(metrics, members, view));
}
