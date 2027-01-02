import {
  DEFAULT_HOLDING_ATR_PERIOD,
  walkComparisons,
  evaluateComparison,
  ownStandingOf,
  evaluateCondition,
  evaluateExpr,
  isEventMetricId,
  markExpr,
  mlModelKey,
  mlProvenance,
  optionMetricField,
  type ConditionNode,
  type Expr,
  inCooldown,
  rateSeriesByMetric,
  type SeriesResolver,
  type Trigger,
  type TriggerState,
  type Truth,
  evaluateMachineCondition,
  isStateDays,
  type Comparison,
  type MachineCondition,
  type MachineExpr,
  type RowEnv,
} from '@tm/domain';
import { describeCondition, formatCheckValue, type SymbolLookup } from '@tm/domain/strategy-text';
import type Decimal from 'decimal.js';
import type {
  ComparisonSummary,
  ConditionBar,
  ConditionCheck,
  ConditionOutcome,
  PhaseConditionReport,
  StoredTruth,
} from './results';

/**
 * Records how a phase's conditions evaluated on each bar, so the results can
 * show which data was found and which conditions held (Design v1.0 §7.3). It
 * re-evaluates with the shared evaluator rather than duplicating its logic.
 */

/** Bars kept per phase before the log keeps only the bars that matter. */
export const MAX_CONDITION_BARS = 2500;

const num = (d: Decimal | undefined): string | null =>
  d === undefined ? null : d.toDecimalPlaces(4).toString();
const stored = (t: Truth): StoredTruth => (t === undefined ? null : t);

function checksFor(
  node: ConditionNode,
  r: SeriesResolver,
  out: ConditionCheck[],
  /** The evaluation's time: a bar that ended then needs no time of its own. */
  now?: string,
): Truth {
  if (node.kind === 'group') {
    for (const child of node.children) checksFor(child, r, out, now);
    const truth = evaluateCondition(node, r);
    out.push({ id: node.id, truth: stored(truth) });
    return truth;
  }
  const truth = evaluateComparison(node, r);
  const check: ConditionCheck = { id: node.id, truth: stored(truth) };
  if (node.operator !== 'is_stale') check.left = num(evaluateExpr(node.left, r));
  // An own standing says where today's value sat in its past year (N440).
  if (node.operator === 'own_high' || node.operator === 'own_low') {
    const s = ownStandingOf(node.left, r);
    check.standing = s
      ? { percentile: s.percentile, window: s.window }
      : { percentile: null, window: 0 };
  }
  if (
    (node.operator === 'top_quintile' || node.operator === 'bottom_quintile') &&
    node.left.kind === 'metric'
  ) {
    const p = r.crossStanding?.(node.left);
    check.quintile = p
      ? { fraction: p.fraction, known: p.known, topFrom: p.topFrom, bottomBelow: p.bottomBelow }
      : { fraction: null, known: null, topFrom: null, bottomBelow: null };
  }
  if (node.right) check.right = num(evaluateExpr(node.right, r));
  if (node.upper) check.upper = num(evaluateExpr(node.upper, r));
  if (node.operator === 'crosses_above' || node.operator === 'crosses_below') {
    check.prevLeft = num(evaluateExpr(node.left, r, 1));
    check.prevRight = node.right ? num(evaluateExpr(node.right, r, 1)) : null;
  }
  const asOf = optionDates([node.left, node.right, node.upper], r);
  if (asOf.length > 0) check.optionsAsOf = asOf;
  const events = eventDates([node.left, node.right, node.upper], r);
  if (events.length > 0) check.eventsAsOf = events;
  const ml = mlReadsOf([node.left, node.right, node.upper], r);
  if (ml.length > 0) check.mlAsOf = ml;
  const inputs = calcInputs([node.left, node.right, node.upper], r, now);
  if (Object.keys(inputs).length > 0) check.inputs = inputs;
  out.push(check);
  return truth;
}

/**
 * The data a calculated side was worked out from (N218): each market value,
 * indicator, metric, statistic or position inside a calculation, by its id.
 * "close 1 bar ago × 1.03" then shows the close it multiplied. Position
 * values add `<id>:entry`, `<id>:peak` and `<id>:close`.
 */
function calcInputs(
  exprs: (Expr | undefined)[],
  r: SeriesResolver,
  now?: string,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  const iso = (t: number | undefined) => (t === undefined ? null : new Date(t).toISOString());
  const visit = (e: Expr, inCalc: boolean) => {
    if (e.kind === 'calc') e.args.forEach((a) => visit(a, true));
    else if (inCalc && e.kind !== 'constant') out[e.id] = num(evaluateExpr(e, r));
    // Which bar a price or indicator came from (N224).
    // Which bar a price or indicator came from, when not the bar just checked (N224).
    if ((e.kind === 'market' || e.kind === 'indicator') && r.barEnd) {
      const at = iso(r.barEnd(e, 0));
      if (at !== now) out[`${e.id}:at`] = at;
    }
    // A position value says what it was worked out from: the entry price, and for
    // the trailing stop the best close since entry and the close checked (ADR 0074).
    if (e.kind === 'position') {
      const p = r.position?.(e.instrumentId);
      if (!p || p.quantity.isZero()) return;
      out[`${e.id}:entry`] = num(p.averagePrice);
      if (p.openedAt !== undefined) out[`${e.id}:opened`] = iso(p.openedAt);
      if (p.checkCloseAt !== undefined) out[`${e.id}:closeAt`] = iso(p.checkCloseAt);
      if (e.field === 'days_held' && p.daysHeld !== undefined)
        out[`${e.id}:days`] = String(p.daysHeld);
      if (e.field === 'minutes_held' && p.minutesHeld !== undefined)
        out[`${e.id}:minutes`] = String(p.minutesHeld);
      // Gain and P/L read the latest close of the position's own bars.
      if (e.field === 'gain_pct' || e.field === 'pnl') {
        const mark = markExpr(e);
        out[`${e.id}:mark`] = num(r.value(mark, 0));
        if (r.barEnd) out[`${e.id}:markAt`] = iso(r.barEnd(mark, 0));
      }
      if (e.field === 'off_peak_pct') {
        out[`${e.id}:peak`] = num(p.peak);
        out[`${e.id}:close`] = num(p.checkClose);
      }
      // The ATR and expected-move exits as values (N221): what was fixed at entry, and the close.
      if (e.field === 'atrs_below_entry') {
        out[`${e.id}:atr`] = num(p.atrAtEntry?.[e.period ?? DEFAULT_HOLDING_ATR_PERIOD]);
        out[`${e.id}:close`] = num(p.checkClose);
      }
      if (e.field === 'expected_moves_1d' || e.field === 'expected_moves_5d') {
        out[`${e.id}:move`] = num(p.moveAtEntry?.[e.field === 'expected_moves_1d' ? 1 : 5]);
        out[`${e.id}:close`] = num(p.checkClose);
      }
    }
  };
  for (const e of exprs) if (e) visit(e, false);
  return out;
}

/** Every node's check on one evaluation, for a record outside the bar logs (N218). */
export function conditionChecks(
  node: ConditionNode,
  r: SeriesResolver,
  now?: string,
): { truth: StoredTruth; checks: ConditionCheck[] } {
  const checks: ConditionCheck[] = [];
  const truth = stored(checksFor(node, r, checks, now));
  return { truth, checks };
}

/** The as-of dates of the options signals a comparison read on this bar. */
function optionDates(exprs: (Expr | undefined)[], r: SeriesResolver): string[] {
  const dates = new Set<string>();
  const visit = (e: Expr | undefined) => {
    if (!e) return;
    if (e.kind === 'metric') {
      const field = optionMetricField(e.metric);
      const p = field ? r.option?.(e.instrumentId, field, 0) : undefined;
      if (p) dates.add(p.source === 'rebuilt' ? `${p.asOfDate} (rebuilt)` : p.asOfDate);
    } else if (e.kind === 'calc') e.args.forEach(visit);
    else if (e.kind === 'stat') visit(e.input);
  };
  exprs.forEach(visit);
  return [...dates];
}

/**
 * The stored model scores a comparison read on this bar (ML brief v1 §10),
 * each as its provenance line: score, model, run, training end, score date.
 */
function mlReadsOf(exprs: (Expr | undefined)[], r: SeriesResolver): string[] {
  const lines = new Set<string>();
  const visit = (e: Expr | undefined) => {
    if (!e) return;
    if (e.kind === 'metric') {
      const key = mlModelKey(e);
      const p = key ? r.ml?.(e.instrumentId, key, 0) : undefined;
      if (key && p) lines.add(mlProvenance(key, p.prediction));
      else if (key) lines.add(`No current score from model ${key}`);
    } else if (e.kind === 'calc') e.args.forEach(visit);
    else if (e.kind === 'stat') visit(e.input);
  };
  exprs.forEach(visit);
  return [...lines];
}

/**
 * The records the earnings, deal and rate metrics of a comparison read on this
 * bar (ADR 0058), in words with their dates (N224): the earnings release, the
 * next earnings date and where it came from, the deal, the T-bill rate's day.
 * The earnings window names both dates and which day of the window the bar was.
 */
function eventDates(exprs: (Expr | undefined)[], r: SeriesResolver): string[] {
  const dates = new Set<string>();
  const rebuilt = (note: string | undefined) => (note === 'rebuilt' ? ' (rebuilt history)' : '');
  const coming = (note: string | undefined) =>
    note === 'edgar'
      ? ' (the actual EDGAR release, as the earnings calendar did not list it yet)'
      : ' (earnings calendar)';
  const signed = (n: number) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');
  const visit = (e: Expr | undefined) => {
    if (!e) return;
    if (e.kind === 'metric') {
      if (e.metric === 'earnings.window') {
        const since = r.event?.(e.instrumentId, 'earnings.days_since_earnings', 0);
        const next = r.event?.(e.instrumentId, 'earnings.next_date_days', 0);
        if (since)
          dates.add(
            `Last earnings release ${since.asOfDate}${rebuilt(since.note)}: this bar is day ${signed(since.value.toNumber())}`,
          );
        if (next)
          dates.add(
            `Next earnings ${next.asOfDate}${coming(next.note)}: this bar is day ${signed(-next.value.toNumber())}`,
          );
        if (!since && !next) dates.add('No earnings dates on record');
        return;
      }
      if (!isEventMetricId(e.metric)) return;
      const p = r.event?.(e.instrumentId, e.metric, 0);
      if (!p) return;
      if (e.metric === 'earnings.next_earnings_days' || e.metric === 'earnings.next_date_days')
        dates.add(`Next earnings ${p.asOfDate}${coming(p.note)}`);
      else if (e.metric.startsWith('earnings.'))
        dates.add(`Earnings release ${p.asOfDate}${rebuilt(p.note)}`);
      else if (e.metric.startsWith('deals.'))
        dates.add(p.note ? `Deal ${p.note} of ${p.asOfDate}` : `Deal of ${p.asOfDate}`);
      else if (e.metric.startsWith('short.'))
        dates.add(`Short interest settled ${p.asOfDate}${p.note ? `, ${p.note}` : ''}`);
      else if (e.metric === 'rates.tbill_3m') dates.add(`T-bill rate of ${p.asOfDate}`);
      else dates.add(`${rateSeriesByMetric(e.metric)?.label ?? 'Rate'} of ${p.asOfDate}`);
    } else if (e.kind === 'calc') e.args.forEach(visit);
    else if (e.kind === 'stat') visit(e.input);
  };
  exprs.forEach(visit);
  return [...dates];
}

/** Why a true condition did not fire, from the trigger state before and after the step. */
export function whyNotFired(
  before: TriggerState,
  after: TriggerState,
  now: number,
  trigger: Trigger,
): ConditionOutcome {
  void now;
  if (after.consecutive < trigger.confirmationBars + 1) return 'confirming';
  if (inCooldown(after, trigger)) return 'cooldown';
  if (trigger.mode === 'once_per_cycle' && before.fired > 0) return 'fired_before';
  return 'already_true';
}

export class ConditionRecorder {
  private readonly bars: ConditionBar[] = [];
  private readonly summaries = new Map<string, ComparisonSummary>();
  private evaluated = 0;
  private trueBars = 0;
  private falseBars = 0;
  private unknownBars = 0;
  private fired = 0;
  /** N728: per-member mode, the days checked and the days a member was entered. */
  private memberDays?: Set<string>;
  private memberFiredDays?: Set<string>;

  constructor(
    private readonly condition: ConditionNode,
    /** Absent for a slot's Exit, which has no trigger (ADR 0049). */
    private readonly trigger: Trigger | undefined,
  ) {
    const walk = (node: ConditionNode) => {
      if (node.kind === 'group') node.children.forEach(walk);
      else
        this.summaries.set(node.id, {
          id: node.id,
          trueBars: 0,
          falseBars: 0,
          unknownBars: 0,
          firstTrue: null,
          lastTrue: null,
        });
    };
    walk(condition);
  }

  /**
   * N728: records one member's check on a group strategy, with the member bound
   * to "this stock". Counted like any check; the row is kept only when true, so
   * a long test over a big group doesn't hold every member-day in memory.
   */
  recordMember(time: string, r: SeriesResolver, instrumentId: string): ConditionBar {
    this.memberDays ??= new Set();
    this.memberFiredDays ??= new Set();
    this.memberDays.add(time);
    const row = this.record(time, r, undefined, false);
    row.instrumentId = instrumentId;
    if (row.truth === true) this.bars.push(row);
    return row;
  }

  /** Records one evaluation and returns its row, so the caller can set the outcome. */
  record(time: string, r: SeriesResolver, cycle?: number, keep = true): ConditionBar {
    const checks: ConditionCheck[] = [];
    const truth = stored(checksFor(this.condition, r, checks, time));
    this.evaluated += 1;
    if (truth === true) this.trueBars += 1;
    else if (truth === false) this.falseBars += 1;
    else this.unknownBars += 1;
    for (const c of checks) {
      const s = this.summaries.get(c.id);
      if (!s) continue;
      if (c.truth === true) {
        s.trueBars += 1;
        s.firstTrue ??= time;
        s.lastTrue = time;
      } else if (c.truth === false) s.falseBars += 1;
      else s.unknownBars += 1;
    }
    const row: ConditionBar = { time, truth, checks };
    if (cycle !== undefined) row.cycle = cycle;
    if (keep) this.bars.push(row);
    return row;
  }

  markFired(row: ConditionBar, outcome: ConditionOutcome = 'fired') {
    row.outcome = outcome;
    if (outcome === 'fired') {
      this.fired += 1;
      this.memberFiredDays?.add(row.time);
    }
  }

  /**
   * N764: a firing whose pick was met, not funded. It opened no cycle, so it
   * no longer counts as a firing.
   */
  markNotFunded(row: ConditionBar) {
    if (row.outcome === 'fired') this.fired -= 1;
    row.outcome = 'not_funded';
    delete row.cycle;
  }

  /** Every row kept, before the report's cap: a traced run reads them all (N997). */
  allBars(): readonly ConditionBar[] {
    return this.bars;
  }

  report(): PhaseConditionReport {
    let bars = this.bars;
    const barsTruncated = bars.length > MAX_CONDITION_BARS;
    if (barsTruncated) {
      // Keep what explains the result: true bars, firings and changes of truth.
      bars = bars.filter(
        (b, i) => b.truth === true || b.outcome !== undefined || b.truth !== bars[i - 1]?.truth,
      );
      if (bars.length > MAX_CONDITION_BARS) {
        bars = bars.filter((b) => b.outcome !== undefined).slice(-MAX_CONDITION_BARS);
      }
    }
    return {
      condition: this.condition,
      ...(this.trigger ? { trigger: this.trigger } : {}),
      evaluated: this.evaluated,
      trueBars: this.trueBars,
      falseBars: this.falseBars,
      unknownBars: this.unknownBars,
      fired: this.fired,
      ...(this.memberDays
        ? {
            perMember: {
              days: this.memberDays.size,
              firedDays: this.memberFiredDays?.size ?? 0,
            },
          }
        : {}),
      comparisons: [...this.summaries.values()],
      bars,
      barsTruncated,
    };
  }
}

/**
 * A state rule's checks on one close, for a transition's Why lines (state-machine
 * brief v1.4 §2.6): plain comparisons as `conditionChecks` records them, a
 * state-day count as the number it read, and state and row references with
 * their truth only.
 */
export function machineConditionChecks(node: MachineCondition, env: RowEnv): ConditionCheck[] {
  const out: ConditionCheck[] = [];
  const visit = (n: MachineCondition) => {
    if (n.kind === 'group') n.children.forEach(visit);
    if (
      n.kind === 'comparison' &&
      !isStateDays(n.left) &&
      !isStateDays(n.right) &&
      !isStateDays(n.upper)
    ) {
      out.push(...conditionChecks(n as Comparison, env.resolver).checks);
      return;
    }
    const check: ConditionCheck = { id: n.id, truth: stored(evaluateMachineCondition(n, env)) };
    if (n.kind === 'comparison') {
      const side = (e: MachineExpr | undefined): string | null => {
        if (!e) return null;
        if (e.kind === 'days_in_state') return String(env.view.daysInState);
        if (e.kind === 'days_in_states') return String(env.view.daysInStates(e.stateIds));
        return num(evaluateExpr(e, env.resolver));
      };
      check.left = side(n.left);
      if (n.right) check.right = side(n.right);
      if (n.upper) check.upper = side(n.upper);
    }
    out.push(check);
  };
  visit(node);
  return out;
}

/**
 * N734: one Entry check in words, each comparison with the values it read:
 * "SPY close is at or above SMA(200) of SPY: 580.12 vs 560.30, true". The
 * process back test and the paper process pass write the same lines.
 */
export function entryCheckWords(
  condition: ConditionNode,
  checks: readonly ConditionCheck[],
  symbol: SymbolLookup,
): string[] {
  const byId = new Map(checks.map((c) => [c.id, c]));
  const v = (x: string | null | undefined) => (x == null ? 'no value' : formatCheckValue(x));
  return [...walkComparisons(condition)].map((c) => {
    const k = byId.get(c.id);
    const read = k
      ? `${v(k.left)}${k.right !== undefined ? ` vs ${v(k.right)}` : ''}${k.upper !== undefined ? ` to ${v(k.upper)}` : ''}`
      : 'not checked';
    const truth = !k || k.truth === null ? 'unknown' : k.truth ? 'true' : 'false';
    return `${describeCondition(c, symbol)}: ${read}, ${truth}`;
  });
}
