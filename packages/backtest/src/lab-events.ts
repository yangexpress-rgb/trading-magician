import {
  createDefinition,
  evaluateCondition,
  holdingCondition,
  labEventWithIds,
  parseDefinition,
  sequentialIds,
  initialTriggerState,
  nyDate,
  stepTrigger,
  withContext,
  crossKey,
  crossSection,
  evaluateExpr,
  CROSS_STANDINGS,
  CONTEXT_INSTRUMENT_ID,
  type Bar,
  type ConditionGroup,
  type ConditionNode,
  type CrossRead,
  type EarningsReleaseSession,
  type LabEventSource,
  type MetricExpr,
  type StrategyDefinition,
  type Trigger,
} from '@tm/domain';
import { realSeries } from './carried-bars';
import { seriesKey, watchOnlyInstruments, type InstrumentRef } from './data';
import { simulate } from './engine';
import { DEFAULT_BACKTEST_INPUTS } from './inputs';
import { MarketView } from './market';

/**
 * Event marks for Pattern Lab's "After an event I choose" runs (design v3 step 1, N968).
 *
 * The event is worked out by the app's own condition code exactly as a back test reads an
 * Entry condition: the same market view over the same bars (carried bars left out, indices only
 * watched), the same clock (every bar end of the instruments the event reads, inside the
 * period), and the same trigger code. "The first bar it becomes true" is the trigger "as soon
 * as it becomes true"; "every bar it is true" is "while it is true"; a named instrument's wait
 * until the window has passed is the trigger's cooldown. The gate (v3 §9) is that these marks
 * equal a back test's entries on the same bars: `lab-events.test.ts`, and the companion's
 * `lab-event parity` on the ML host's own bars.
 */

export interface LabEventMarkInput {
  /** The event, with the builder's ids already pointed at the bars' ids. */
  event: ConditionGroup;
  /** The instrument "this stock" means, and whose events these are. */
  target: string;
  /** Bars by instrument id, oldest first: daily unless `intervals` says otherwise. */
  bars: ReadonlyMap<string, Bar[]>;
  /** The bar interval of each instrument's bars, where it isn't daily (hourly runs, N971). */
  intervals?: ReadonlyMap<string, LabEventInterval>;
  /** Every instrument of `bars`: indices (the VIX) are only watched, as in back tests. */
  instruments: ReadonlyMap<string, InstrumentRef>;
  /** The first and last day the event is looked for (New York dates, both included). */
  from: string;
  to: string;
  count: 'first' | 'every';
  /** Bars after an event in which no new one is counted. */
  cooldown: number;
  /**
   * The target's place among the day's members for each standing metric (N981), by the metric's
   * `crossKey` and New York day; absent when the event reads no standing across the universe.
   */
  cross?: (key: string, day: string) => CrossRead | undefined;
  /** The target's earnings releases by New York trading day (N981), for the earnings metric. */
  earnings?: ReadonlyMap<string, EarningsReleaseSession>;
}

export interface LabEventMarks {
  /** Bar ends (epoch ms) of the bars the event was counted on. */
  marks: number[];
  /** Bars the event was worked out on, true on, and unknown on (too little history, a gap). */
  steps: number;
  trueSteps: number;
  unknownSteps: number;
  /** Every step's end, so a mark's next bar can be found. */
  clock: number[];
}

/** The bar interval an event reads: daily, hourly, or 5- and 1-minute bars (step 5, N976). */
export type LabEventInterval = '1d' | '1h' | '5m' | '1m';

const KEY = (instrumentId: string, interval: LabEventInterval = '1d') =>
  seriesKey({ instrumentId, interval, adjustment: 'split_and_dividend', session: 'regular' });

/** The series of an input, each under its own interval's key. */
function seriesOf(input: LabEventMarkInput): Map<string, Bar[]> {
  const series = new Map<string, Bar[]>();
  for (const [id, bars] of input.bars) series.set(KEY(id, input.intervals?.get(id)), bars);
  return series;
}

/** The back-test trigger a run's counting is: the same code decides both (N968). */
export function labEventTrigger(count: 'first' | 'every', cooldown: number): Trigger {
  return {
    mode: count === 'first' ? 'on_transition' : 'while_true',
    // A cooldown of N lets the trigger fire again N evaluations later: a window of W bars after
    // the event bar is W + 1.
    cooldownBars: cooldown > 0 ? cooldown + 1 : 0,
    confirmationBars: 0,
  };
}

export function markLabEvents(input: LabEventMarkInput): LabEventMarks {
  const watchOnly = watchOnlyInstruments(input.instruments);
  const real = realSeries(seriesOf(input), input.instruments, watchOnly);
  const view = new MarketView(real, watchOnly);
  const bound = withContext(view, input.target);
  let today = '';
  const cross = input.cross;
  const earnings = input.earnings;
  const r = {
    ...bound,
    ...(cross ? { crossStanding: (e: MetricExpr) => cross(crossKey(e), today) } : {}),
    ...(earnings
      ? {
          earningsOn: (id: string, day: string) =>
            id === input.target || id === CONTEXT_INSTRUMENT_ID ? earnings.get(day) : undefined,
        }
      : {}),
  };
  // The clock as the engine sets it: the bar ends of every instrument the run reads, indices aside.
  const ends = new Set<number>();
  const used = new Set([input.target, ...readIds(input.event)]);
  for (const id of used) {
    if (watchOnly.has(id)) continue;
    for (const b of real.get(KEY(id, input.intervals?.get(id))) ?? []) {
      const day = nyDate(b.start);
      if (day >= input.from && day <= input.to) ends.add(Date.parse(b.end));
    }
  }
  const clock = [...ends].sort((a, b) => a - b);
  const trigger = labEventTrigger(input.count, input.cooldown);
  const state = initialTriggerState();
  const marks: number[] = [];
  let trueSteps = 0;
  let unknownSteps = 0;
  for (const now of clock) {
    view.advance(now);
    if (cross) today = nyDate(new Date(now));
    const truth = evaluateCondition(input.event, r);
    if (truth === true) trueSteps += 1;
    if (truth === undefined) unknownSteps += 1;
    if (stepTrigger(state, truth, now, trigger)) marks.push(now);
  }
  return { marks, steps: clock.length, trueSteps, unknownSteps, clock };
}

/** The metrics an event ranks across the universe (N981), each once by its `crossKey`. */
export function labEventCrossMetrics(event: ConditionGroup): MetricExpr[] {
  const out = new Map<string, MetricExpr>();
  const walk = (n: ConditionNode): void => {
    if (n.kind === 'group') n.children.forEach(walk);
    else if (CROSS_STANDINGS.includes(n.operator) && n.left.kind === 'metric')
      out.set(crossKey(n.left), n.left);
  };
  walk(event);
  return [...out.values()];
}

/**
 * The standing metrics' values of one stock on each New York day of its clock inside the period,
 * by `crossKey` (N981): the same metric code and market view the marking reads, so a stock's
 * place among the day's members is formed from the values the group strategies' standings pass
 * forms it from.
 */
export function labEventMetricValues(
  input: Omit<LabEventMarkInput, 'cross'>,
  metrics: readonly MetricExpr[],
): Map<string, Map<string, number>> {
  const out = new Map(metrics.map((m) => [crossKey(m), new Map<string, number>()]));
  if (metrics.length === 0) return out;
  const watchOnly = watchOnlyInstruments(input.instruments);
  const real = realSeries(seriesOf(input), input.instruments, watchOnly);
  const view = new MarketView(real, watchOnly);
  const r = withContext(view, input.target);
  for (const b of real.get(KEY(input.target, input.intervals?.get(input.target))) ?? []) {
    const day = nyDate(b.start);
    if (day < input.from || day > input.to) continue;
    view.advance(Date.parse(b.end));
    for (const m of metrics) {
      const v = evaluateExpr({ ...m, instrumentId: CONTEXT_INSTRUMENT_ID }, r);
      if (v !== undefined) out.get(crossKey(m))?.set(day, v.toNumber());
    }
  }
  return out;
}

/**
 * Each member's place among the day's members (N981), from every stock's values: on each day,
 * the stocks that were members then and had a value, ranked by the same cross-section code as
 * the group strategies' standings (at least 50 known values, ties share the lower rank).
 * Returns the reader one stock's marking passes as `cross`.
 */
export function labEventCrossReads(
  stocks: readonly {
    id: string;
    values: ReadonlyMap<string, ReadonlyMap<string, number>>;
    member: (day: string) => boolean;
  }[],
): (id: string) => (key: string, day: string) => CrossRead | undefined {
  // `${id}|${key}` -> day -> place.
  const reads = new Map<string, Map<string, CrossRead>>();
  const keys = new Set(stocks.flatMap((s) => [...s.values.keys()]));
  for (const key of keys) {
    const byDay = new Map<string, { id: string; v: number }[]>();
    for (const s of stocks)
      for (const [day, v] of s.values.get(key) ?? []) {
        if (!Number.isFinite(v) || !s.member(day)) continue;
        const row = byDay.get(day);
        if (row) row.push({ id: s.id, v });
        else byDay.set(day, [{ id: s.id, v }]);
      }
    for (const [day, row] of byDay) {
      const section = crossSection(row.map((x) => x.v));
      section.places.forEach((p, i) => {
        if (!p) return;
        const { id, v } = row[i] as { id: string; v: number };
        const k = `${id}|${key}`;
        let m = reads.get(k);
        if (!m) reads.set(k, (m = new Map()));
        m.set(day, {
          ...p,
          value: Math.fround(v),
          known: section.known,
          topFrom: section.topFrom ?? null,
          bottomBelow: section.bottomBelow ?? null,
        });
      });
    }
  }
  return (id) => (key, day) => reads.get(`${id}|${key}`)?.get(day);
}

/** The instrument ids an event reads. */
function readIds(node: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if (k === 'instrumentId' && typeof x === 'string') out.push(x);
      else walk(x);
    }
  };
  walk(node);
  return out;
}

/**
 * The gate's other side (v3 §9): the same event as an app strategy's Enter when, back tested on
 * the same bars. Each firing opens its own cycle ("independent cycles"), buys one share at the
 * next bar's open and sells at the open after a day held, so no holding hides a firing. Returns
 * the bar end (epoch ms) of every Entry firing that opened a cycle, with the run's counts of the
 * bars its Entry was checked on, true on and unknown on.
 */
export function labEventBacktestEntries(input: LabEventMarkInput): {
  entries: number[];
  evaluated: number;
  trueBars: number;
  unknownBars: number;
} {
  const account = '00000000-0000-4000-8000-0000000000e1';
  const def = createDefinition(sequentialIds('lab-event'));
  delete def.risk.trailingStopPct;
  def.entry.condition = labEventWithIds(input.event, (id) => id, input.target);
  def.entry.trigger = labEventTrigger(input.count, input.cooldown);
  def.execution.reentry = { ...def.execution.reentry, mode: 'independent_cycles' };
  const order = {
    id: 'buy',
    legLabel: 'buy',
    instrumentId: input.target,
    accountId: account,
    side: 'buy' as const,
    quantity: { type: 'units' as const, value: '1', rounding: 'down' as const },
    orderType: 'market' as const,
    timeInForce: 'day' as const,
    timing: { mode: 'immediate' as const },
  };
  def.entry.orders = [order];
  def.exit.condition.children = [
    holdingCondition('held', input.target, 'days_held', 'gte', '1') as never,
  ];
  def.exit.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  def.exit.orders = [{ ...order, id: 'sell', legLabel: 'sell', side: 'close' as never }];
  const series = seriesOf(input);
  const result = simulate({
    definition: parseDefinition(def),
    instruments: input.instruments,
    inputs: {
      ...DEFAULT_BACKTEST_INPUTS,
      from: input.from,
      to: input.to,
      interval: input.intervals?.get(input.target) ?? '1d',
      slippageBps: '0',
      initialCapital: '100000000',
    },
    data: { series, dataVersions: ['lab-event-parity'], warnings: [] },
  });
  const entry = result.conditions?.entry;
  if (!entry) throw new Error('The back test did not report its Entry checks');
  return {
    entries: entry.bars
      .filter((b) => b.outcome === 'fired' && b.cycle !== undefined)
      .map((b) => Date.parse(b.time)),
    evaluated: entry.evaluated,
    trueBars: entry.trueBars,
    unknownBars: entry.unknownBars,
  };
}

/** Minutes in a bar of each intraday period, for the hold of a strategy made from an event. */
export const LAB_EVENT_BAR_MINUTES = { day: 0, '1h': 60, '5m': 5, '1m': 1 } as const;

/** A pick's amount in a strategy made from an event: the owner changes it in the builder. */
export const LAB_EVENT_STRATEGY_AMOUNT = '1000';

/**
 * "Make this a strategy" (design v3 §7, step 4, N973): the event as the Entry, held for the
 * window's length. Each stock (and every stock): the S&P 500 as a group, each member bought on its
 * own; a named instrument: that instrument, or the one watched after it. On the hour bar the hold
 * is the window's hours. The strategy starts as a draft the owner can change; nothing runs.
 */
export function labEventStrategy(input: {
  source: LabEventSource;
  /** Bars in the window (the win's). */
  window: number;
  period: 'day' | '1h' | '5m' | '1m';
  accountId: string;
  /** App instrument ids by ticker, for the instruments the strategy trades. */
  ids: Readonly<Record<string, string>>;
}): StrategyDefinition {
  const { source, window, period } = input;
  const def = createDefinition();
  const group = source.on.kind === 'each' || source.watch.kind === 'every';
  const traded = group
    ? CONTEXT_INSTRUMENT_ID
    : source.watch.kind === 'named'
      ? input.ids[source.watch.symbol]
      : source.on.kind === 'named'
        ? input.ids[source.on.symbol]
        : undefined;
  if (!traded) throw new Error('The instrument to trade is not registered in the app.');
  if (group) def.trade = { kind: 'group', universe: { type: 'builtin', id: 'sp500' } };
  // For each stock the event's "each stock" is the member; for a named one it stays as built.
  def.entry.condition = source.event;
  def.entry.trigger = labEventTrigger(source.count, source.cooldown);
  def.execution.reentry = { ...def.execution.reentry, mode: 'independent_cycles' };
  const order = {
    id: 'buy',
    legLabel: 'Buy',
    instrumentId: traded,
    accountId: input.accountId,
    side: 'buy' as const,
    quantity: {
      type: 'notional' as const,
      value: LAB_EVENT_STRATEGY_AMOUNT,
      rounding: 'up' as const,
    },
    orderType: 'market' as const,
    timeInForce: 'day' as const,
    timing: { mode: 'immediate' as const },
  };
  def.entry.orders = [order];
  def.exit.mirrorEntry = false;
  def.exit.condition.children = [
    (period === 'day'
      ? holdingCondition('held', traded, 'days_held', 'gte', String(window))
      : holdingCondition(
          'held',
          traded,
          'minutes_held',
          'gte',
          String(window * LAB_EVENT_BAR_MINUTES[period]),
        )) as never,
  ];
  def.exit.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  def.exit.orders = [{ ...order, id: 'sell', legLabel: 'Sell', side: 'close' as never }];
  return parseDefinition(def);
}
