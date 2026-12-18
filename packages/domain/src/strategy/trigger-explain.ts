import { shownPct } from '../decimals';
import Decimal from 'decimal.js';
import {
  CONTEXT_INSTRUMENT_ID,
  evaluateComparison,
  evaluateExpr,
  markExpr,
  UNARY_OPERATORS,
  walkComparisons,
  type ComparisonOperator,
  type ConditionNode,
  type Expr,
  type PositionField,
  type SeriesResolver,
} from './index';
import { describeExpr, formatCheckValue, OPERATOR_SYMBOLS, type SymbolLookup } from './text';

/**
 * Why a trigger event came out as it did (N742, ADR 0206): each comparison of
 * the condition with the measure's words, its reading, what it needed and
 * whether it held, plus the position anchors behind position measures. Written
 * by the runtime when it evaluates, so an order can explain itself later
 * without re-reading prices or the strategy.
 */
export interface TriggerExplain {
  v: 1;
  /** Truth of the whole condition: true, false, or null (unknown: missing or stale data). */
  truth: boolean | null;
  leaves: ExplainLeaf[];
  anchors: ExplainAnchor[];
}

export interface ExplainLeaf {
  /** The comparison node's id. */
  id: string;
  /** The left side's expression id (the key in the raw values). */
  leftId: string;
  /** The measure in the builder's words, e.g. "XYL position off best close since entry %". */
  measure: string;
  /** The left side as read, full precision; null when there was none. */
  reading: string | null;
  operator: ComparisonOperator;
  /** What the right side says, e.g. "8" or "SMA(50) of XYL close"; null for one-sided tests. */
  needed: string | null;
  /** The right side as read; null when there is none. */
  threshold: string | null;
  /** Between/outside: the upper bound's words and reading. */
  upperNeeded?: string | null;
  upper?: string | null;
  /** Whether the comparison held; null when it could not be worked out. */
  met: boolean | null;
  /** The position measure the left side reads, to find its anchor and calculation. */
  position?: { instrumentId: string; field: PositionField };
}

/** What a holding stood at when it was checked: the numbers behind position measures. */
export interface ExplainAnchor {
  instrumentId: string;
  symbol: string;
  side: 'long' | 'short';
  quantity: string;
  entryPrice: string;
  /** When Entry first filled (ISO). */
  entryAt?: string;
  /** Best close since entry (highest for a long, lowest for a short). */
  bestClose?: string;
  /** The close it was checked with, and when that bar ended (ISO). */
  close?: string;
  closeAt?: string;
  /** The price Gain % and Profit or loss read. */
  mark?: string;
  daysHeld?: number;
  minutesHeld?: number;
  atrAtEntry?: Record<string, string>;
  moveAtEntry?: Record<string, string>;
}

/** The expression with "this instrument" bound to `id`, so its words name the symbol. */
function bindContext(e: Expr, id: string | undefined): Expr {
  if (!id) return e;
  switch (e.kind) {
    case 'constant':
      return e;
    case 'calc':
      return { ...e, args: e.args.map((a) => bindContext(a, id)) };
    case 'stat':
      return { ...e, input: bindContext(e.input, id) as typeof e.input };
    default:
      return e.instrumentId === CONTEXT_INSTRUMENT_ID ? { ...e, instrumentId: id } : e;
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * The explanation of one evaluation, read from the same resolver the runtime
 * decided with (N742). `contextInstrumentId` names the instrument "this
 * instrument" stands for, when the view binds one.
 */
export function explainCondition(
  condition: ConditionNode,
  view: SeriesResolver,
  symbol: SymbolLookup,
  truth: boolean | undefined,
): TriggerExplain {
  const ctx = view.contextInstrumentId;
  const read = (e: Expr | undefined) => (e ? (evaluateExpr(e, view)?.toString() ?? null) : null);
  const leaves: ExplainLeaf[] = [];
  const anchors = new Map<string, ExplainAnchor>();
  for (const c of walkComparisons(condition)) {
    const unary = UNARY_OPERATORS.includes(c.operator);
    let met: boolean | null;
    try {
      met = evaluateComparison(c, view) ?? null;
    } catch {
      met = null;
    }
    const leaf: ExplainLeaf = {
      id: c.id,
      leftId: c.left.id,
      measure: describeExpr(bindContext(c.left, ctx), symbol),
      reading: read(c.left),
      operator: c.operator,
      needed: unary || !c.right ? null : describeExpr(bindContext(c.right, ctx), symbol),
      threshold: unary ? null : read(c.right),
      met,
    };
    if (c.operator === 'between' || c.operator === 'outside') {
      leaf.upperNeeded = c.upper ? describeExpr(bindContext(c.upper, ctx), symbol) : null;
      leaf.upper = read(c.upper);
    }
    if (c.left.kind === 'position') {
      const id = c.left.instrumentId === CONTEXT_INSTRUMENT_ID && ctx ? ctx : c.left.instrumentId;
      leaf.position = { instrumentId: id, field: c.left.field };
      const p = view.position?.(c.left.instrumentId);
      if (p && !p.quantity.isZero()) {
        const a: ExplainAnchor = anchors.get(id) ?? {
          instrumentId: id,
          symbol: symbol(id) ?? '?',
          side: p.quantity.isNegative() ? 'short' : 'long',
          quantity: p.quantity.toString(),
          entryPrice: p.averagePrice.toString(),
        };
        if (p.openedAt !== undefined) a.entryAt = iso(p.openedAt);
        if (p.peak) a.bestClose = p.peak.toString();
        if (p.checkClose) a.close = p.checkClose.toString();
        if (p.checkCloseAt !== undefined) a.closeAt = iso(p.checkCloseAt);
        if (p.daysHeld !== undefined) a.daysHeld = p.daysHeld;
        if (p.minutesHeld !== undefined) a.minutesHeld = p.minutesHeld;
        if (p.atrAtEntry)
          a.atrAtEntry = Object.fromEntries(
            Object.entries(p.atrAtEntry).map(([k, v]) => [k, v.toString()]),
          );
        if (p.moveAtEntry)
          a.moveAtEntry = Object.fromEntries(
            Object.entries(p.moveAtEntry).map(([k, v]) => [k, String(v)]),
          );
        if (c.left.field === 'gain_pct' || c.left.field === 'pnl') {
          const mark = evaluateExpr(markExpr(c.left), view);
          if (mark) a.mark = mark.toString();
        }
        anchors.set(id, a);
      }
    }
    leaves.push(leaf);
  }
  return { v: 1, truth: truth ?? null, leaves, anchors: [...anchors.values()] };
}

const PLAIN: Partial<Record<ComparisonOperator, (c: number) => boolean>> = {
  lt: (c) => c < 0,
  lte: (c) => c <= 0,
  gt: (c) => c > 0,
  gte: (c) => c >= 0,
  eq: (c) => c === 0,
  neq: (c) => c !== 0,
};

function plainMet(op: ComparisonOperator, left: string | null, right: string | null) {
  const f = PLAIN[op];
  if (!f || left == null || right == null) {
    if (op === 'is_true' && left != null) {
      try {
        return !new Decimal(left).isZero();
      } catch {
        return null;
      }
    }
    if (op === 'is_available') return left != null;
    if ((op === 'between' || op === 'outside') && left != null && right != null) return null;
    return null;
  }
  try {
    return f(new Decimal(left).comparedTo(new Decimal(right)));
  } catch {
    return null;
  }
}

/**
 * For trigger events recorded before N742: the stored {expression id: value}
 * map joined against the condition the order's version holds. Crossings and
 * ranges can't be re-decided from one reading, so they show the reading only.
 * `anchors` are the holding's numbers when the caller can still find them.
 */
export function explainFromValues(
  condition: ConditionNode,
  values: Record<string, unknown>,
  symbol: SymbolLookup,
  truth: boolean | null,
  options: { contextInstrumentId?: string | undefined; anchors?: ExplainAnchor[] } = {},
): TriggerExplain {
  const ctx = options.contextInstrumentId;
  const val = (id: string | undefined): string | null => {
    if (!id) return null;
    const v = values[id];
    return v == null ? null : String(v);
  };
  const leaves: ExplainLeaf[] = [];
  for (const c of walkComparisons(condition)) {
    const unary = UNARY_OPERATORS.includes(c.operator);
    const reading = val(c.left.id);
    const threshold = unary
      ? null
      : c.right?.kind === 'constant'
        ? c.right.value
        : val(c.right?.id);
    const leaf: ExplainLeaf = {
      id: c.id,
      leftId: c.left.id,
      measure: describeExpr(bindContext(c.left, ctx), symbol),
      reading,
      operator: c.operator,
      needed: unary || !c.right ? null : describeExpr(bindContext(c.right, ctx), symbol),
      threshold,
      met: plainMet(c.operator, reading, threshold),
    };
    if (c.operator === 'between' || c.operator === 'outside') {
      leaf.upperNeeded = c.upper ? describeExpr(bindContext(c.upper, ctx), symbol) : null;
      leaf.upper = c.upper?.kind === 'constant' ? c.upper.value : val(c.upper?.id);
      if (reading != null && threshold != null && leaf.upper != null) {
        try {
          const l = new Decimal(reading);
          const inside = l.gte(threshold) && l.lte(leaf.upper);
          leaf.met = c.operator === 'between' ? inside : !inside;
        } catch {
          leaf.met = null;
        }
      }
    }
    if (c.left.kind === 'position')
      leaf.position = {
        instrumentId:
          c.left.instrumentId === CONTEXT_INSTRUMENT_ID && ctx ? ctx : c.left.instrumentId,
        field: c.left.field,
      };
    leaves.push(leaf);
  }
  return { v: 1, truth, leaves, anchors: options.anchors ?? [] };
}

/** Whether a stored detail is an explanation this code can read. */
export function isTriggerExplain(x: unknown): x is TriggerExplain {
  return (
    typeof x === 'object' &&
    x !== null &&
    (x as { v?: unknown }).v === 1 &&
    Array.isArray((x as { leaves?: unknown }).leaves)
  );
}

// ---- Words -----------------------------------------------------------------

/** A reading for people: whole numbers as they are, others to 2 decimals. */
export const readingText = (raw: string | null | undefined): string =>
  raw == null ? 'no reading' : formatCheckValue(raw);

const money = (raw: string) => {
  try {
    return `$${new Decimal(raw).toDecimalPlaces(2).toFixed(2)}`;
  } catch {
    return `$${raw}`;
  }
};

const pct = (raw: string | null | undefined) => (raw == null ? '?' : `${shownPct(raw)}%`);

/** What a comparison needed, e.g. "≥ 8", "between 1 and 2", "holds". */
export function neededText(leaf: ExplainLeaf): string {
  const op = OPERATOR_SYMBOLS[leaf.operator];
  if (UNARY_OPERATORS.includes(leaf.operator)) return op;
  const side = (needed: string | null | undefined, value: string | null | undefined) => {
    if (needed == null) return '?';
    // A constant reads as itself; a series shows its words and what it read.
    if (value != null && needed !== value) return `${needed} (${readingText(value)})`;
    return value != null ? readingText(value) : needed;
  };
  if (leaf.operator === 'between' || leaf.operator === 'outside')
    return `${op} ${side(leaf.needed, leaf.threshold)} and ${side(leaf.upperNeeded, leaf.upper)}`;
  return `${op} ${side(leaf.needed, leaf.threshold)}`;
}

/**
 * How a position measure was worked out, from the holding's anchors (N742),
 * e.g. "best close $101.03 → close $91.80 = 9.13% given back". Undefined when
 * the anchors that measure needs were not kept.
 */
export function leafCalculation(
  leaf: ExplainLeaf,
  anchors: readonly ExplainAnchor[],
): string | undefined {
  if (!leaf.position) return undefined;
  const a = anchors.find((x) => x.instrumentId === leaf.position?.instrumentId);
  if (!a) return undefined;
  const entry = money(a.entryPrice);
  switch (leaf.position.field) {
    case 'off_peak_pct':
      if (!a.bestClose || !a.close) return undefined;
      return `best close ${money(a.bestClose)} → close ${money(a.close)} = ${pct(leaf.reading)} given back`;
    case 'gain_pct': {
      const now = a.mark ?? a.close;
      return now
        ? `entry ${entry} → ${a.mark ? 'last' : 'close'} ${money(now)} = ${pct(leaf.reading)}`
        : `entry ${entry}`;
    }
    case 'pnl': {
      const now = a.mark ?? a.close;
      return now
        ? `(${money(now)} − entry ${entry}) × ${a.quantity} = ${leaf.reading == null ? '?' : money(leaf.reading)}`
        : undefined;
    }
    case 'entry_price':
      return `average of the Entry fills`;
    case 'days_held':
      return a.entryAt
        ? `trading days since Entry filled on ${a.entryAt.slice(0, 10)}, counting that day`
        : 'trading days since Entry filled, counting that day';
    case 'minutes_held':
      return a.entryAt ? `minutes since Entry filled at ${a.entryAt}` : undefined;
    case 'atrs_below_entry': {
      const atr = a.atrAtEntry && Object.values(a.atrAtEntry)[0];
      if (!atr || !a.close) return undefined;
      return `(entry ${entry} − close ${money(a.close)}) ÷ ATR at entry ${money(atr)} = ${readingText(leaf.reading)}`;
    }
    case 'expected_moves_1d':
    case 'expected_moves_5d': {
      const h = leaf.position.field === 'expected_moves_1d' ? '1' : '5';
      const move = a.moveAtEntry?.[h];
      if (!move || !a.close) return undefined;
      return `(close ${money(a.close)} − entry ${entry}) ÷ (entry × ${pct(new Decimal(move).times(100).toString())} expected ${h}-day move) = ${readingText(leaf.reading)}`;
    }
    default:
      return undefined;
  }
}

/** The comparisons that made the result: those that held when it came out true, else those that didn't. */
export function decidingLeaves(x: TriggerExplain): ExplainLeaf[] {
  if (x.truth === true) return x.leaves.filter((l) => l.met === true);
  if (x.truth === false) return x.leaves.filter((l) => l.met === false);
  return x.leaves.filter((l) => l.met === null);
}

/** One line on why: e.g. "Exit fired: XYL position off best close since entry % was 9.13, needed ≥ 8". */
export function verdictText(x: TriggerExplain, phase: 'entry' | 'exit'): string {
  const name = phase === 'entry' ? 'Entry' : 'Exit';
  const deciding = decidingLeaves(x);
  const words = (l: ExplainLeaf) =>
    `${l.measure} was ${readingText(l.reading)}, needed ${neededText(l)}`;
  if (x.truth === true)
    return deciding.length ? `${name} fired: ${deciding.map(words).join('; ')}` : `${name} fired`;
  if (x.truth === false)
    return deciding.length
      ? `${name} not met: ${deciding.map(words).join('; ')}`
      : `${name} not met`;
  return `${name} could not be decided: a reading was missing or stale`;
}
