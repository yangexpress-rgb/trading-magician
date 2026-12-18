import Decimal from 'decimal.js';
import { stockGroupSymbols } from '../market/stock-groups';
import { riskSeries } from './risk-exits';
import { expectedMoveCloses, expectedMoveExprs } from './expected-move-exit';
import { holdingMoveExprs, holdingSeries } from './holding-values';
import { trailingStopCloses } from './trailing-stop';
import {
  CONTEXT_INSTRUMENT_ID,
  evaluateCondition,
  withContext,
  type SeriesResolver,
  type Truth,
} from './evaluate';
import {
  computeMetric,
  dailyClose,
  isEventMetric,
  mlModelKey,
  isFundamentalMetric,
  isOptionsMetric,
  metricExprRef,
  metricReferences,
  metricRequirements,
} from './metrics';
import type {
  BuiltinUniverse,
  ConditionGroup,
  Expr,
  GroupUniverse,
  IndicatorExpr,
  MarketExpr,
  MetricRef,
  PlannedOrder,
  SelectionCount,
  StrategyDefinition,
} from './schema';
import { isCalendarSchedule, scheduleOf } from './schedule';
import { walkComparisons, walkExpr, walkExpressions } from './tree';
import { markExpr, OWN_STANDING_LOOKBACK_BARS } from './evaluate';
import { OWN_STANDINGS } from './schema';

/**
 * Selection groups and per-leg conditions (Design v1.2 items 1 and 2) as pure
 * functions the back tester and the paper runtime share.
 *
 * Both turn an Entry into "slots": one per universe member (selection) or one
 * per Entry leg (legs). Each slot holds at most one cycle at a time, and a
 * slot's cycle runs the ordinary Entry-then-Exit machinery on a slot
 * definition: that slot's one Entry leg and the Exit legs for its
 * instrument. A v1.1 strategy has no slots and runs exactly as before.
 */

export type SlotMode = 'none' | 'selection' | 'legs';

/** A selection's candidates: a group's universe, or the Entry legs themselves. */
export type Universe = GroupUniverse | { type: 'legs' };

/**
 * A selection as the engines run it: a group from What to trade (ADR 0073),
 * or schema 2's ranked legs kept as saved. Not stored in this shape.
 */
export interface Selection {
  universe: Universe;
  /** Absent: no ranking, every member that passes the filter is a candidate. */
  ranking?: MetricRef | undefined;
  direction: 'desc' | 'asc';
  count: SelectionCount;
  preFilter?: ConditionGroup | undefined;
  /** No "Left the group" exit rule: a rebalance never sells a holding (ADR 0059). */
  keepHoldings?: boolean | undefined;
}

/** How many an unranked group may hold when no risk limit says (the largest list). */
export const UNRANKED_GROUP_LIMIT = 600;

/** Whether Exit has the "Left the group" rule (ADR 0073). */
export const hasLeftGroupRule = (def: Pick<StrategyDefinition, 'exit'>) =>
  (def.exit.rules ?? []).some((r) => r.kind === 'leftGroup');

/** The group What to trade names, as a selection the engines run, or undefined. */
export function selectionOf(
  def: Pick<StrategyDefinition, 'trade' | 'exit' | 'risk'>,
): Selection | undefined {
  const t = def.trade;
  if (t.kind !== 'group') return undefined;
  return {
    universe: t.universe,
    ranking: t.ranking ? { metric: t.ranking.metric, params: t.ranking.params } : undefined,
    direction: t.ranking?.direction ?? 'desc',
    count: t.ranking?.count ?? {
      type: 'fixed',
      value: def.risk.maxInstrumentsHeld ?? UNRANKED_GROUP_LIMIT,
    },
    preFilter: t.filter,
    keepHoldings: !hasLeftGroupRule(def),
  };
}

/**
 * Schema 2's Selection group of "these legs" (ADR 0049), kept as saved
 * (ADR 0073): the Entry legs are the candidates, ranked by the metric. It
 * runs as per-leg conditions do, with the ranking picking which qualifying
 * legs fire.
 */
export function rankedLegs(def: Pick<StrategyDefinition, 'entry'>): Selection | undefined {
  const r = def.entry.rankedLegs;
  if (!r) return undefined;
  return {
    universe: { type: 'legs' },
    ranking: { metric: r.metric, params: r.params },
    direction: r.direction,
    count: r.count,
    preFilter: r.preFilter,
  };
}

export function slotModeOf(def: StrategyDefinition): SlotMode {
  if (def.trade.kind === 'group') return 'selection';
  if (rankedLegs(def) || def.entry.orders.some((o) => o.legCondition)) return 'legs';
  return 'none';
}

/** The metric a group ranks by, if any. */
export const groupRanking = (def: Pick<StrategyDefinition, 'trade'>): MetricRef | undefined =>
  def.trade.kind === 'group' && def.trade.ranking
    ? { metric: def.trade.ranking.metric, params: def.trade.ranking.params }
    : undefined;

export interface Slot {
  /** The Entry leg, or the Selection group's template leg. */
  legId: string;
  instrumentId: string;
}

export const slotKey = (s: Slot) => `${s.legId}|${s.instrumentId}`;

/** How many members a Selection group holds: N, or a percentage rounded down, at least 1. */
export function selectionCount(selection: Selection, universeSize: number): number {
  if (selection.count.type === 'fixed') return selection.count.value;
  return Math.max(1, Math.floor((universeSize * selection.count.value) / 100));
}

/** A universe's instruments: a list as given, or a built-in one resolved by the caller. */
export function universeMembers(
  selection: Selection,
  builtin: (id: BuiltinUniverse) => readonly string[],
): string[] {
  if (selection.universe.type === 'legs') return [];
  const ids =
    selection.universe.type === 'list'
      ? selection.universe.instrumentIds
      : builtin(selection.universe.id);
  return [...new Set(ids)];
}

// ---------------------------------------------------------------------------
// Ranking (item 1)
// ---------------------------------------------------------------------------

export type ExclusionReason = 'filter_false' | 'filter_unknown' | 'no_value';

export const EXCLUSION_LABELS: Record<ExclusionReason, string> = {
  filter_false: 'Failed the pre-filter',
  filter_unknown: 'Pre-filter could not be evaluated (not enough data)',
  no_value: 'No metric value: fewer bars than the lookback needs, or a missing price',
};

export interface RankingRow {
  instrumentId: string;
  symbol: string;
  /** The ranking metric's value, or null when it can't be worked out (never 0). */
  value: string | null;
  /** The pre-filter's result: true when there is none, null when unknown. */
  filter: boolean | null;
  /** 1 for the best ranked member; null when left out of the ranking. */
  rank: number | null;
  selected: boolean;
  excluded: ExclusionReason | null;
}

export interface RankingResult {
  rows: RankingRow[];
  selected: string[];
  count: number;
}

/**
 * Scores every member as of the bar being evaluated, applies the pre-filter,
 * sorts and takes the top N. Ties break by symbol, alphabetically, so runs
 * are reproducible; a null metric or a failing pre-filter leaves a member
 * out; fewer passing members than N means holding only those, and none
 * means cash.
 */
export function rankUniverse(
  selection: Selection,
  members: readonly string[],
  view: SeriesResolver,
  symbolOf: (id: string) => string,
): RankingResult {
  const count = selectionCount(selection, members.length);
  const scored = members.map((instrumentId) => {
    const r = withContext(view, instrumentId);
    const filter: Truth =
      selection.preFilter && hasComparisons(selection.preFilter)
        ? evaluateCondition(selection.preFilter, r)
        : true;
    const value = selection.ranking ? computeMetric(selection.ranking, instrumentId, r) : undefined;
    const excluded: ExclusionReason | null =
      filter === false
        ? 'filter_false'
        : filter === undefined
          ? 'filter_unknown'
          : selection.ranking && value === undefined
            ? 'no_value'
            : null;
    return { instrumentId, symbol: symbolOf(instrumentId), value, filter, excluded };
  });
  const ranked = scored
    .filter((s) => s.excluded === null)
    .sort((a, b) => {
      // Without a ranking, members keep alphabetical order (ADR 0073).
      const byValue = !selection.ranking
        ? 0
        : selection.direction === 'desc'
          ? (b.value as Decimal).comparedTo(a.value as Decimal)
          : (a.value as Decimal).comparedTo(b.value as Decimal);
      return byValue || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0);
    });
  const selected = ranked.slice(0, count).map((s) => s.instrumentId);
  const rankOf = new Map(ranked.map((s, i) => [s.instrumentId, i + 1]));
  const chosen = new Set(selected);
  const rows: RankingRow[] = [
    ...ranked,
    ...scored
      .filter((s) => s.excluded !== null)
      .sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0)),
  ].map((s) => ({
    instrumentId: s.instrumentId,
    symbol: s.symbol,
    value: s.value === undefined ? null : s.value.toString(),
    filter: s.filter ?? null,
    rank: rankOf.get(s.instrumentId) ?? null,
    selected: chosen.has(s.instrumentId),
    excluded: s.excluded,
  }));
  return { rows, selected, count };
}

// ---------------------------------------------------------------------------
// Per-leg conditions (item 2)
// ---------------------------------------------------------------------------

/** Three-valued AND: false wins, then unknown. */
const and = (a: Truth, b: Truth): Truth =>
  a === false || b === false ? false : a === undefined || b === undefined ? undefined : true;

export function hasComparisons(g: ConditionGroup): boolean {
  for (const _ of walkComparisons(g)) return true;
  return false;
}

/** Whether a condition reads "this instrument" anywhere (ADR 0073: per candidate). */
export function readsThisInstrument(g: ConditionGroup): boolean {
  for (const e of walkExpressions(g))
    if ('instrumentId' in e && e.instrumentId === CONTEXT_INSTRUMENT_ID) return true;
  return false;
}

export interface LegRow {
  legId: string;
  instrumentId: string;
  symbol: string;
  /** Entry condition and leg condition together; null when unknown. */
  passed: boolean | null;
  /** The ranking metric, for a Selection group of these legs. */
  value: string | null;
  selected: boolean;
}

/**
 * Which Entry legs qualify on this bar: a leg fires only when the Entry
 * condition (when it has one) and its own leg condition are both true; a
 * leg without a leg condition follows the Entry condition alone. In a
 * Selection group of these legs, the group's pre-filter must hold too and
 * only the top N qualifying legs by the ranking metric fire (ties by
 * symbol); a leg whose metric is null can't be compared and doesn't fire.
 */
export function selectLegs(
  def: StrategyDefinition,
  view: SeriesResolver,
  symbolOf: (id: string) => string,
): { rows: LegRow[]; selected: Slot[] } {
  const phase: Truth = hasComparisons(def.entry.condition)
    ? evaluateCondition(def.entry.condition, view)
    : true;
  const ranked = rankedLegs(def);
  const rows: LegRow[] = def.entry.orders.map((o) => {
    const r = withContext(view, o.instrumentId);
    const own: Truth = and(
      o.legCondition && hasComparisons(o.legCondition)
        ? evaluateCondition(o.legCondition, r)
        : true,
      ranked?.preFilter && hasComparisons(ranked.preFilter)
        ? evaluateCondition(ranked.preFilter, r)
        : true,
    );
    const passed: Truth = and(phase, own);
    const value = ranked?.ranking ? computeMetric(ranked.ranking, o.instrumentId, r) : undefined;
    return {
      legId: o.id,
      instrumentId: o.instrumentId,
      symbol: symbolOf(o.instrumentId),
      passed: passed ?? null,
      value: value === undefined ? null : value.toString(),
      selected: false,
    };
  });
  let chosen = rows.filter((r) => r.passed === true);
  if (ranked) {
    const sign = ranked.direction === 'desc' ? -1 : 1;
    chosen = chosen
      .filter((r) => r.value !== null)
      .sort(
        (a, b) =>
          sign * new Decimal(a.value as string).comparedTo(new Decimal(b.value as string)) ||
          (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0),
      )
      .slice(0, selectionCount(ranked, def.entry.orders.length));
  }
  for (const r of chosen) r.selected = true;
  return {
    rows,
    selected: chosen.map((r) => ({ legId: r.legId, instrumentId: r.instrumentId })),
  };
}

// ---------------------------------------------------------------------------
// Slots: what to enter and exit on an evaluation
// ---------------------------------------------------------------------------

export interface HeldSlot {
  key: string;
  /** Cycle id (runtime) or number (back test), as the caller knows it. */
  id: string;
  /** Only an open position is exited by a rebalance; one still entering is left alone. */
  open: boolean;
}

export interface SlotPlan {
  enter: Slot[];
  /** Held slots whose cycles exit because the selection moved on. */
  exit: string[];
}

/**
 * Selection groups rebalance on every evaluation: members selected but not
 * held are entered, held members no longer selected are exited, and held
 * members still selected are kept (no selling and buying back). Per-leg
 * conditions keep entry-only semantics on a daily schedule, so legs fire
 * only when the strategy holds nothing, as a v1.1 cycle does; on a
 * calendar schedule each scheduled evaluation re-selects the legs the same
 * way a Selection group does. Exits from the Exit condition and exit rules
 * are separate and run on every bar.
 */
export function planSlots(input: {
  mode: Exclude<SlotMode, 'none'>;
  scheduled: boolean;
  candidates: readonly Slot[];
  held: readonly HeldSlot[];
  /** New entries are halted (daily loss, drawdown, kill switch or pause). */
  halted: boolean;
  /** A Selection group that keeps each pick until its own Exit (ADR 0059). */
  keepHoldings?: boolean;
  /**
   * The members still in the group, when Entry conditions are checked per
   * candidate (ADR 0073): a holding that stays in the group is kept even if
   * its Entry conditions are false now. Absent: the candidates.
   */
  inGroup?: readonly Slot[];
}): SlotPlan {
  const wanted = new Set((input.inGroup ?? input.candidates).map(slotKey));
  const heldKeys = new Set(input.held.map((h) => h.key));
  const rebalance = input.mode === 'selection' || input.scheduled;
  const exit =
    rebalance && !input.keepHoldings
      ? input.held.filter((h) => h.open && !wanted.has(h.key)).map((h) => h.id)
      : [];
  let enter: Slot[];
  if (input.halted) enter = [];
  else if (!rebalance) enter = input.held.length === 0 ? [...input.candidates] : [];
  else enter = input.candidates.filter((c) => !heldKeys.has(slotKey(c)));
  return { enter, exit };
}

export function isScheduled(def: StrategyDefinition): boolean {
  return isCalendarSchedule(scheduleOf(def));
}

const bindOrder = (o: PlannedOrder, instrumentId: string): PlannedOrder =>
  o.instrumentId === CONTEXT_INSTRUMENT_ID ? { ...o, instrumentId } : o;

/**
 * The definition a slot's cycle runs: the slot's Entry leg bound to its
 * instrument (a Selection group's sizing split equally across the N
 * selections) and the Exit legs for that instrument. Everything else,
 * including conditions, is the strategy's own; conditions read the slot's
 * instrument through `withContext`.
 */
export function slotDefinition(def: StrategyDefinition, slot: Slot, count = 1): StrategyDefinition {
  const template = def.entry.orders.find((o) => o.id === slot.legId);
  if (!template) throw new Error(`No Entry leg ${slot.legId}`);
  const { legCondition: _drop, ...leg } = bindOrder(template, slot.instrumentId);
  void _drop;
  // A group's leg amount is per pick, unless it is a total split equally (ADR 0073).
  const entry: PlannedOrder =
    def.trade.kind === 'group' && def.trade.splitTotal === true && count > 1
      ? {
          ...leg,
          quantity: {
            ...leg.quantity,
            value: new Decimal(leg.quantity.value).div(count).toDecimalPlaces(10).toString(),
          },
        }
      : leg;
  const exits = def.exit.orders
    .filter((o) => o.instrumentId === CONTEXT_INSTRUMENT_ID || o.instrumentId === slot.instrumentId)
    .map((o) => bindOrder(o, slot.instrumentId));
  // A slot's Exit has no trigger: its condition is checked directly (ADR 0049).
  const { trigger: _noTrigger, ...exit } = def.exit;
  void _noTrigger;
  return {
    ...def,
    entry: { ...def.entry, orders: [entry] },
    exit: { ...exit, orders: exits },
    execution: { ...def.execution, legOrder: undefined },
  };
}

// ---------------------------------------------------------------------------
// Data the rules read
// ---------------------------------------------------------------------------

export type SeriesNeed = MarketExpr | IndicatorExpr;

/** Every condition tree of a definition, with where it lives. */
export function conditionTrees(def: StrategyDefinition): { tree: ConditionGroup; where: string }[] {
  const out = [
    { tree: def.entry.condition, where: 'entry' },
    { tree: def.exit.condition, where: 'exit' },
  ];
  for (const o of def.entry.orders)
    if (o.legCondition) out.push({ tree: o.legCondition, where: `leg:${o.id}` });
  if (def.trade.kind === 'group' && def.trade.filter)
    out.push({ tree: def.trade.filter, where: 'preFilter' });
  if (def.entry.rankedLegs?.preFilter)
    out.push({ tree: def.entry.rankedLegs.preFilter, where: 'preFilter' });
  // Entry groups (v1.2 item 8).
  for (const g of def.groups ?? []) {
    out.push({ tree: g.entry.condition, where: `group:${g.id}:entry` });
    out.push({ tree: g.exit.condition, where: `group:${g.id}:exit` });
  }
  return out;
}

/** Entry and Exit orders of the strategy and of every entry group. */
function everyOrder(def: StrategyDefinition): PlannedOrder[] {
  return [def, ...(def.groups ?? [])].flatMap((p) => [...p.entry.orders, ...p.exit.orders]);
}

/** Every expression in conditions and order prices. */
export function definitionExpressions(def: StrategyDefinition): Expr[] {
  const all: Expr[] = [];
  for (const { tree } of conditionTrees(def)) all.push(...walkExpressions(tree));
  for (const o of everyOrder(def)) {
    if (o.limitPrice) all.push(...walkExpr(o.limitPrice));
    if (o.stopPrice) all.push(...walkExpr(o.stopPrice));
  }
  // The expected-move exit reads its options metric at entry (ADR 0053).
  all.push(...expectedMoveExprs(def));
  // Exit when's expected moves at entry (N221) read the options signal too.
  all.push(...holdingMoveExprs(def));
  return all;
}

/** Instruments a slot can stand for: universe members, or the Entry legs' instruments. */
export function contextInstruments(def: StrategyDefinition, members: readonly string[]): string[] {
  if (def.trade.kind === 'group') return [...members];
  return [...new Set(def.entry.orders.map((o) => o.instrumentId))].filter(
    (id) => id !== CONTEXT_INSTRUMENT_ID,
  );
}

/** Metric references a definition ranks or fires by. */
function definitionMetrics(def: StrategyDefinition): MetricRef[] {
  const refs: MetricRef[] = [];
  const ranking = groupRanking(def);
  if (ranking) refs.push(ranking);
  return refs;
}

/**
 * The bar series a definition reads, for loading data ahead of a run. An
 * expression inside a statistical function is listed further back by the
 * function's window, so its whole history is loaded; metrics list the daily
 * series they read; "this instrument" expands to every member or leg.
 */
export function definitionSeries(
  def: StrategyDefinition,
  members: readonly string[] = [],
): SeriesNeed[] {
  const contexts = contextInstruments(def, members);
  const out: SeriesNeed[] = [];
  const bindAll = (e: SeriesNeed): SeriesNeed[] =>
    e.instrumentId === CONTEXT_INSTRUMENT_ID
      ? contexts.map((id) => ({ ...e, instrumentId: id }))
      : [e];
  const visit = (e: Expr, extra: number) => {
    switch (e.kind) {
      case 'constant':
        return;
      case 'market':
      case 'indicator':
        out.push(...bindAll({ ...e, offset: e.offset + extra }));
        return;
      case 'position':
        out.push(...bindAll(markExpr(e)));
        return;
      case 'metric': {
        const ids = e.instrumentId === CONTEXT_INSTRUMENT_ID ? contexts : [e.instrumentId];
        for (const id of ids)
          for (const s of metricRequirements(metricExprRef(e), id))
            out.push({ ...s, offset: s.offset + extra + (e.offset ?? 0) });
        return;
      }
      case 'stat':
        visit(e.input, extra + e.period - 1 + (e.offset ?? 0));
        return;
      case 'calc':
        for (const a of e.args) visit(a, extra);
        return;
    }
  };
  for (const { tree } of conditionTrees(def))
    for (const c of walkComparisons(tree)) {
      // An own standing reads its metric over the past year and more (N437).
      const back = OWN_STANDINGS.includes(c.operator) ? OWN_STANDING_LOOKBACK_BARS : 0;
      for (const side of [c.left, c.right, c.upper]) if (side) visit(side, back);
      if (back && c.left.kind === 'metric') visit(dailyClose(c.left.instrumentId), back);
    }
  for (const o of everyOrder(def)) {
    if (o.limitPrice) visit(o.limitPrice, 0);
    if (o.stopPrice) visit(o.stopPrice, 0);
  }
  for (const ref of definitionMetrics(def)) {
    for (const id of contexts) out.push(...metricRequirements(ref, id));
  }
  // ATR sizing and ATR stops (v1.2 item 9).
  for (const e of riskSeries(def)) visit(e, 0);
  // The expected-move exit (ADR 0053): its metric at entry, then closes at the stops' bar size.
  for (const e of [...expectedMoveExprs(def), ...expectedMoveCloses(def), ...holdingMoveExprs(def)])
    visit(e, 0);
  // The trailing stop (ADR 0059): closes at the stops' bar size (O144).
  for (const e of trailingStopCloses(def)) visit(e, 0);
  // Exit when's holding values (N217, N221): closes at the Check Exit bar size, ATRs at entry.
  for (const e of holdingSeries(def)) visit(e, 0);
  return out;
}

/**
 * Instruments whose company filings a definition reads through fundamental
 * metrics (v1.2 item 6), "this instrument" expanded to every member or leg.
 * Empty when the strategy uses no fundamental metric.
 */
export function fundamentalInstruments(
  def: StrategyDefinition,
  members: readonly string[] = [],
): string[] {
  const contexts = contextInstruments(def, members);
  const ids = new Set<string>();
  const add = (id: string) => {
    if (id === CONTEXT_INSTRUMENT_ID) for (const c of contexts) ids.add(c);
    else ids.add(id);
  };
  for (const e of definitionExpressions(def))
    if (e.kind === 'metric' && isFundamentalMetric(e.metric)) add(e.instrumentId);
  for (const ref of definitionMetrics(def))
    if (isFundamentalMetric(ref.metric)) for (const id of contexts) ids.add(id);
  return [...ids];
}

/** Whether a definition uses any fundamental metric (it then needs a company data feed). */
export function usesFundamentals(def: StrategyDefinition): boolean {
  return (
    definitionExpressions(def).some((e) => e.kind === 'metric' && isFundamentalMetric(e.metric)) ||
    definitionMetrics(def).some((r) => isFundamentalMetric(r.metric))
  );
}

/**
 * Underlyings whose end-of-day options signals a definition reads (options
 * data brief v2 §5.3), "this instrument" expanded to every member or leg.
 * Options metrics are conditions only in Phase 1, so rankings don't count.
 */
export function optionInstruments(
  def: StrategyDefinition,
  members: readonly string[] = [],
): string[] {
  const contexts = contextInstruments(def, members);
  const ids = new Set<string>();
  for (const e of definitionExpressions(def)) {
    if (e.kind !== 'metric' || !isOptionsMetric(e.metric)) continue;
    if (e.instrumentId === CONTEXT_INSTRUMENT_ID) for (const c of contexts) ids.add(c);
    else ids.add(e.instrumentId);
  }
  // Ranking a Selection group, or picking the best leg, reads every member or leg.
  if (definitionMetrics(def).some((r) => isOptionsMetric(r.metric)))
    for (const c of contexts) ids.add(c);
  // A process block's IV gate (N566) reads its underlying's signal.
  for (const b of def.process?.blocks ?? []) {
    if (!b.ivGate) continue;
    const leg = def.entry.orders.find((o) => o.id === b.id);
    if (leg) ids.add(leg.instrumentId);
  }
  return [...ids];
}

/**
 * Instruments whose earnings, deal or rate data a definition reads (free
 * data feeds brief v1 §6), "this instrument" expanded to every member or leg,
 * with the metric ids read for each.
 */
export function eventInstruments(
  def: StrategyDefinition,
  members: readonly string[] = [],
): Map<string, Set<string>> {
  const contexts = contextInstruments(def, members);
  const out = new Map<string, Set<string>>();
  const add = (id: string, metric: string) => {
    const set = out.get(id) ?? new Set<string>();
    set.add(metric);
    out.set(id, set);
  };
  for (const e of definitionExpressions(def)) {
    if (e.kind !== 'metric' || !isEventMetric(e.metric)) continue;
    if (e.instrumentId === CONTEXT_INSTRUMENT_ID) for (const c of contexts) add(c, e.metric);
    else add(e.instrumentId, e.metric);
  }
  for (const r of definitionMetrics(def))
    if (isEventMetric(r.metric)) for (const c of contexts) add(c, r.metric);
  return out;
}

/** Whether a definition uses any options metric (it then needs the options feed). */
export function usesOptions(def: StrategyDefinition): boolean {
  return (
    definitionExpressions(def).some((e) => e.kind === 'metric' && isOptionsMetric(e.metric)) ||
    definitionMetrics(def).some((r) => isOptionsMetric(r.metric))
  );
}

/** Instruments a definition reads besides its legs: benchmarks and fixed references. */
export function referencedInstruments(def: StrategyDefinition): string[] {
  const ids = new Set<string>();
  for (const e of definitionExpressions(def)) {
    if ('instrumentId' in e && e.instrumentId !== CONTEXT_INSTRUMENT_ID) ids.add(e.instrumentId);
    if (e.kind === 'metric') for (const id of metricReferences(metricExprRef(e))) ids.add(id);
  }
  for (const ref of definitionMetrics(def)) for (const id of metricReferences(ref)) ids.add(id);
  return [...ids];
}

/** A list universe's members; a built-in one is resolved by the caller. */
export function listMembers(def: StrategyDefinition): string[] {
  const u = def.trade.kind === 'group' ? def.trade.universe : undefined;
  return u?.type === 'list' ? [...new Set(u.instrumentIds)] : [];
}

/**
 * How many members a strategy's group has today: a list's own, a built-in
 * group's current list (0 without a group). Paper runs over any group size
 * since bars stay loaded between passes (ADR 0087, which settled N13 / O17);
 * only the bars a run keeps loaded are limited.
 */
export function groupMemberCount(def: StrategyDefinition): number {
  if (def.trade.kind !== 'group') return 0;
  const u = def.trade.universe;
  return u.type === 'builtin' ? stockGroupSymbols(u.id).length : listMembers(def).length;
}

/**
 * The stored model scores a definition reads (ML brief v1 §8): by model
 * series key, the instruments whose scores it reads, "this instrument"
 * expanded to every member or leg. Ranking a Selection group by `ml.score`
 * reads every member.
 */
export function mlReads(
  def: StrategyDefinition,
  members: readonly string[] = [],
): Map<string, Set<string>> {
  const contexts = contextInstruments(def, members);
  const out = new Map<string, Set<string>>();
  const add = (key: string, id: string) => {
    const set = out.get(key) ?? new Set<string>();
    if (id === CONTEXT_INSTRUMENT_ID) for (const c of contexts) set.add(c);
    else set.add(id);
    out.set(key, set);
  };
  for (const e of definitionExpressions(def)) {
    if (e.kind !== 'metric') continue;
    const key = mlModelKey(e);
    if (key) add(key, e.instrumentId);
  }
  for (const r of definitionMetrics(def)) {
    const key = mlModelKey(r);
    if (key) for (const c of contexts) add(key, c);
  }
  return out;
}

/** Whether a definition reads any stored model score. */
export function usesMl(def: StrategyDefinition): boolean {
  return mlReads(def).size > 0;
}

// ---------------------------------------------------------------------------
// Funding in rank order (O-042, N764, ADR 0211)
// ---------------------------------------------------------------------------

/** A new Selection pick to fund: its slot and what its Entry would cost at the decision price. */
export interface FundingPick<T> {
  pick: T;
  /** Undefined when the pick can't be priced: it is passed on and its order path decides. */
  cost: Decimal | undefined;
}

export interface NotFundedPick<T> {
  pick: T;
  /** What the pick's Entry would have cost. */
  needed: Decimal;
  /** What was left for it after the higher-ranked picks. */
  left: Decimal;
}

/**
 * N764 (ADR 0211): new Selection picks are funded in rank order. Each pick,
 * highest rank first, is funded when its cost fits in what is left of `room`
 * (buying power and the strategy's exposure room after holdings, orders still
 * working and what this pass closes); a pick that doesn't fit is met, not
 * funded, and a later, cheaper pick may still fit, as each order's own
 * check would let it. Paper (at the close) and the back test cut the same way.
 */
export function fundInRankOrder<T>(
  picks: readonly FundingPick<T>[],
  room: Decimal,
): { funded: T[]; notFunded: NotFundedPick<T>[] } {
  let left = Decimal.max(room, 0);
  const funded: T[] = [];
  const notFunded: NotFundedPick<T>[] = [];
  for (const { pick, cost } of picks) {
    if (cost === undefined) {
      funded.push(pick);
      continue;
    }
    if (cost.lte(left)) {
      funded.push(pick);
      left = left.minus(cost);
    } else notFunded.push({ pick, needed: cost, left });
  }
  return { funded, notFunded };
}

/**
 * The room new picks may use (N764): the lower of buying power (equity) and
 * the strategy exposure limit, less what is already committed.
 */
export function fundingRoom(input: {
  equity: Decimal;
  committed: Decimal;
  maxStrategyExposure?: string | undefined;
}): Decimal {
  const cap = input.maxStrategyExposure
    ? Decimal.min(input.equity, new Decimal(input.maxStrategyExposure))
    : input.equity;
  return cap.minus(input.committed);
}

/** What a Selection run's Entry check keeps about funding (N764), in `detail.funding`. */
export interface EntryFunding {
  /** New picks funded at this close, in rank order. */
  funded: { instrumentId: string; rank: number | null }[];
  /** Picks met but not funded at this close: what each would have cost and what was left. */
  notFunded: {
    instrumentId: string;
    rank: number | null;
    needed: string;
    left: string;
    when: 'close' | 'open';
  }[];
}
