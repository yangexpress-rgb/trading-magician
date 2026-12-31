import {
  CONTEXT_INSTRUMENT_ID,
  computeCrossStandings,
  crossKey,
  nyDate,
  regularSession,
  tradingDays,
  type Bar,
  type ConditionGroup,
  type ConditionNode,
  type Expr,
  type LabEventSource,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import type { InstrumentRef } from './data';
import { seriesKey } from './data';
import { simulate } from './engine';
import { DEFAULT_BACKTEST_INPUTS } from './inputs';
import {
  labEventBacktestEntries,
  labEventCrossMetrics,
  labEventCrossReads,
  labEventMetricValues,
  labEventStrategy,
  markLabEvents,
  type LabEventMarkInput,
} from './lab-events';
import { MarketView } from './market';

/**
 * The step 1 gate of "After an event I choose" (design v3 §9, N968), exact: the event marks
 * equal an app back test's entries on the same bars. Every mark's next bar is a back-test buy,
 * and every back-test buy is the next bar of a mark, for each way of counting.
 */

const STOCK = '00000000-0000-4000-8000-0000000000a1';
const SPY = '00000000-0000-4000-8000-0000000000a2';
const VIX = '00000000-0000-4000-8000-0000000000a3';
const INSTRUMENTS = new Map<string, InstrumentRef>([
  [STOCK, { symbol: 'AAA', assetClass: 'stock', lotSize: '1' }],
  [SPY, { symbol: 'SPY', assetClass: 'etf', lotSize: '1' }],
  [VIX, { symbol: 'VIX', assetClass: 'index', lotSize: '1' }],
]);

/** A seeded random walk of daily bars on NYSE days; `skip` days have no bar. */
function walk(seed: number, from: string, n: number, start: number, skip = new Set<number>()) {
  let s = seed;
  const rnd = () => {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
    return s / 2_147_483_648;
  };
  const days = tradingDays(from, '2030-12-31').slice(0, n);
  let px = start;
  const bars: Bar[] = [];
  days.forEach((d, i) => {
    const open = px * (1 + (rnd() - 0.5) * 0.01);
    const close = open * (1 + (rnd() - 0.5) * 0.04);
    px = close;
    if (skip.has(i)) return;
    const session = regularSession(d)!;
    bars.push({
      start: session.open,
      end: session.close,
      open: new Decimal(open.toFixed(4)),
      high: new Decimal((Math.max(open, close) * 1.005).toFixed(4)),
      low: new Decimal((Math.min(open, close) * 0.995).toFixed(4)),
      close: new Decimal(close.toFixed(4)),
      // Zero volume on a few days: carried bars, which back tests read as such.
      volume: new Decimal(i % 97 === 5 ? 0 : Math.round(1e6 * (0.5 + rnd()))),
    });
  });
  return bars;
}

let n = 0;
const id = () => `n${++n}`;
const src = (instrumentId: string) =>
  ({
    instrumentId,
    interval: '1d',
    adjustment: 'split_and_dividend',
    session: 'regular',
  }) as const;
const close = (instrumentId: string, offset = 0): Expr => ({
  kind: 'market',
  id: id(),
  field: 'close',
  offset,
  ...src(instrumentId),
});
const ind = (
  instrumentId: string,
  name: string,
  params: Record<string, number | string>,
  field: 'close' | 'volume' = 'close',
): Expr => ({ kind: 'indicator', id: id(), name, params, field, offset: 0, ...src(instrumentId) });
const k = (value: string): Expr => ({ kind: 'constant', id: id(), value });
const cmp = (left: Expr, operator: string, right: Expr): ConditionNode =>
  ({ kind: 'comparison', id: id(), left, operator, right }) as ConditionNode;
const all = (...children: ConditionNode[]): ConditionGroup => ({
  kind: 'group',
  id: id(),
  op: 'and',
  negate: false,
  children,
});
const any = (negate: boolean, ...children: ConditionNode[]): ConditionGroup => ({
  kind: 'group',
  id: id(),
  op: 'or',
  negate,
  children,
});

const C = CONTEXT_INSTRUMENT_ID;
const streak = (inst: string, x: string) =>
  cmp(ind(inst, 'STREAK', { direction: 'down', minPct: 0 }), 'gte', k(x));
const EVENTS: Record<string, ConditionGroup> = {
  'lower three sessions in a row': all(streak(C, '3')),
  'below its 20-day average while the VIX is above 20': all(
    cmp(close(C), 'lt', ind(C, 'SMA', { period: 20 })),
    cmp(close(VIX), 'gt', k('20')),
  ),
  'crosses above its 50-day average, or not on heavy volume': any(
    false,
    cmp(close(C), 'crosses_above', ind(C, 'SMA', { period: 50 })),
    any(
      true,
      cmp(ind(C, 'SMA', { period: 1 }, 'volume'), 'gt', {
        kind: 'calc',
        id: id(),
        op: 'mul',
        args: [ind(C, 'SMA', { period: 20 }, 'volume'), k('1.3')],
      } as Expr),
    ),
  ),
  'SPY down two days in a row and the stock above yesterday': all(
    streak(SPY, '2'),
    cmp(close(C), 'gt', close(C, 1)),
  ),
  // Unknown on the stock's missing days, where SPY has a bar: the trigger sees no false there.
  'SPY down two days in a row, or the stock above yesterday': any(
    false,
    streak(SPY, '2'),
    cmp(close(C), 'gt', close(C, 1)),
  ),
};

// Gaps in the stock's bars: the market view then reads the event as unknown, as back tests do.
const bars = new Map<string, Bar[]>([
  [STOCK, walk(7, '2017-01-03', 700, 50, new Set([120, 121, 400]))],
  [SPY, walk(11, '2017-01-03', 700, 220)],
  // The VIX around 20, with days it published nothing: back tests read its latest close.
  [
    VIX,
    walk(13, '2017-01-03', 700, 20)
      .map((b, i) => {
        const v = new Decimal((20 + 5 * Math.sin(i / 9) + (i % 7) * 0.3).toFixed(2));
        return { ...b, open: v, high: v, low: v, close: v };
      })
      .filter((_, i) => i % 50 !== 3),
  ],
]);

function base(
  event: ConditionGroup,
  target = STOCK,
): Omit<LabEventMarkInput, 'count' | 'cooldown'> {
  return { event, target, bars, instruments: INSTRUMENTS, from: '2017-03-01', to: '2019-09-30' };
}

const days = (ts: number[]) => ts.map((t) => nyDate(new Date(t - 1)));

/** Marks and the back test's Entry firings, with each side's counts of bars. */
function both(input: LabEventMarkInput) {
  const m = markLabEvents(input);
  const app = labEventBacktestEntries(input);
  return {
    ours: {
      entries: days(m.marks),
      evaluated: m.steps,
      trueBars: m.trueSteps,
      unknownBars: m.unknownSteps,
    },
    app: { ...app, entries: days(app.entries) },
  };
}

describe('event marks equal an app back test’s entries on the same bars (v3 §9 gate)', () => {
  for (const [name, event] of Object.entries(EVENTS))
    for (const [count, cooldown] of [
      ['first', 0],
      ['every', 0],
      ['first', 10],
      ['every', 5],
    ] as const)
      it(`${name}: ${count} bar, cooldown ${cooldown}`, () => {
        const { ours, app } = both({ ...base(event), count, cooldown });
        expect(ours.entries.length).toBeGreaterThan(3);
        expect(ours).toEqual(app);
      });

  it('a named instrument watched on itself: SPY lower three sessions in a row', () => {
    const { ours, app } = both({ ...base(all(streak(C, '3')), SPY), count: 'first', cooldown: 10 });
    expect(ours.entries.length).toBeGreaterThan(3);
    expect(ours).toEqual(app);
  });

  it('counts the bars it could not work out', () => {
    const m = markLabEvents({
      ...base(EVENTS['SPY down two days in a row, or the stock above yesterday']!),
      count: 'first',
      cooldown: 0,
    });
    expect(m.unknownSteps).toBeGreaterThan(0);
    expect(m.trueSteps).toBeGreaterThan(m.marks.length);
  });

  it('a cooldown of the window keeps events at least a window apart', () => {
    const m = markLabEvents({
      ...base(EVENTS['lower three sessions in a row']!),
      count: 'every',
      cooldown: 10,
    });
    for (let i = 1; i < m.marks.length; i++) {
      const a = m.clock.indexOf(m.marks[i - 1]!);
      const b = m.clock.indexOf(m.marks[i]!);
      expect(b - a).toBeGreaterThan(10);
    }
  });
});

/** Hourly bars of a walk: 9:30 to 10:00, then on the hour to 16:00 (Pattern Lab's 1h bars). */
function hours(daily: Bar[], seed: number): Bar[] {
  let s = seed;
  const rnd = () => {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
    return s / 2_147_483_648;
  };
  const out: Bar[] = [];
  for (const d of daily) {
    const open = Date.parse(d.start);
    const starts = [0, 30, 90, 150, 210, 270, 330].map((m) => open + m * 60_000);
    let px = d.open.toNumber();
    starts.forEach((t, i) => {
      const end = i === 0 ? t + 30 * 60_000 : t + 60 * 60_000;
      const o = px;
      const c = o * (1 + (rnd() - 0.5) * 0.012);
      px = c;
      out.push({
        start: new Date(t).toISOString(),
        end: new Date(end).toISOString(),
        open: new Decimal(o.toFixed(4)),
        high: new Decimal((Math.max(o, c) * 1.002).toFixed(4)),
        low: new Decimal((Math.min(o, c) * 0.998).toFixed(4)),
        close: new Decimal(c.toFixed(4)),
        volume: new Decimal(Math.round(1e5 * (0.5 + rnd()))),
      });
    });
  }
  return out;
}

describe('hourly events equal an app back test’s entries on the same bars (N971)', () => {
  const hourly = (e: Expr): Expr =>
    e.kind === 'market' || e.kind === 'indicator' ? { ...e, interval: '1h' } : e;
  const stockHours = hours(bars.get(STOCK)!, 5);
  const hourBars = new Map<string, Bar[]>([
    [STOCK, stockHours],
    [VIX, bars.get(VIX)!],
  ]);
  const hourEvents: Record<string, ConditionGroup> = {
    'lower three hours in a row': all(
      cmp(hourly(ind(C, 'STREAK', { direction: 'down', minPct: 0 })), 'gte', k('3')),
    ),
    'below its 20-hour average while the VIX closed above 20': all(
      cmp(hourly(close(C)), 'lt', hourly(ind(C, 'SMA', { period: 20 }))),
      cmp(close(VIX), 'gt', k('20')),
    ),
  };
  for (const [name, event] of Object.entries(hourEvents))
    for (const [count, cooldown] of [
      ['first', 0],
      ['every', 0],
      ['first', 7],
    ] as const)
      it(`${name}: ${count} bar, cooldown ${cooldown}`, () => {
        const input: LabEventMarkInput = {
          event,
          target: STOCK,
          bars: hourBars,
          intervals: new Map([[STOCK, '1h']]),
          instruments: INSTRUMENTS,
          from: '2017-03-01',
          to: '2018-06-30',
          count,
          cooldown,
        };
        const m = markLabEvents(input);
        const app = labEventBacktestEntries(input);
        expect(m.marks.length).toBeGreaterThan(10);
        expect({
          entries: m.marks,
          evaluated: m.steps,
          trueBars: m.trueSteps,
          unknownBars: m.unknownSteps,
        }).toEqual(app);
      });
});

describe('"Make this a strategy" (N973): the event as the Entry, held for the window', () => {
  const ACCOUNT = '00000000-0000-4000-8000-0000000000e9';
  const source = (
    event: ConditionGroup,
    on: 'each' | 'SPY',
    watch: 'same' | 'every' = 'same',
  ): LabEventSource => ({
    kind: 'event',
    event,
    symbols: { [SPY]: 'SPY' },
    on: on === 'each' ? { kind: 'each' } : { kind: 'named', symbol: on },
    watch: { kind: watch },
    count: 'first',
    cooldown: on === 'each' ? 0 : 10,
  });

  it('buys at the open after each event and sells after the window', () => {
    const event = all(streak(SPY, '3'));
    const def = labEventStrategy({
      source: source(event, 'SPY'),
      window: 10,
      period: 'day',
      accountId: ACCOUNT,
      ids: { SPY },
    });
    expect(def.trade.kind).toBe('assets');
    const marks = markLabEvents({ ...base(event, SPY), count: 'first', cooldown: 10 });
    const r = simulate({
      definition: def,
      instruments: INSTRUMENTS,
      inputs: {
        ...DEFAULT_BACKTEST_INPUTS,
        from: '2017-03-01',
        to: '2019-09-30',
        slippageBps: '0',
        initialCapital: '100000000',
      },
      data: {
        series: new Map([
          [
            seriesKey({
              instrumentId: SPY,
              interval: '1d',
              adjustment: 'split_and_dividend',
              session: 'regular',
            }),
            bars.get(SPY)!,
          ],
        ]),
        dataVersions: ['t'],
        warnings: [],
      },
    });
    const spy = bars.get(SPY)!;
    const at = new Map(spy.map((b, i) => [Date.parse(b.end), i]));
    const filled = (r.orders ?? []).filter((o) => o.outcome === 'filled');
    const decided = (phase: string) =>
      filled
        .filter((o) => o.phase === phase)
        .map((o) => at.get(Date.parse(o.decidedAt ?? '')) as number);
    const buys = decided('entry');
    const sells = decided('exit');
    // Every event is a buy, decided on the event bar and filled at the next open.
    // An event on the period's last bar fills after it, and none fills on a carried bar (no
    // volume): no buy for those.
    const events = marks.marks
      .map((t) => at.get(t) as number)
      .filter((i) => !spy[i + 1]?.volume.isZero());
    expect(events.length - buys.length).toBeLessThanOrEqual(1);
    expect(buys).toEqual(events.slice(0, buys.length));
    expect(buys.length).toBeGreaterThan(3);
    // Held for the window: the sale is decided on the 10th session held, filled at the next open.
    for (let i = 0; i < sells.length; i++)
      expect((sells[i] as number) - (buys[i] as number)).toBe(10);
  });

  it('trades every member for each stock, and for a market event watched on every stock', () => {
    for (const [on, watch] of [
      ['each', 'same'],
      ['SPY', 'every'],
    ] as const) {
      const def = labEventStrategy({
        source: source(all(streak(on === 'each' ? C : SPY, '3')), on, watch),
        window: 5,
        period: '1h',
        accountId: ACCOUNT,
        ids: { SPY },
      });
      expect(def.trade).toEqual({ kind: 'group', universe: { type: 'builtin', id: 'sp500' } });
      expect(def.entry.orders[0]?.instrumentId).toBe(C);
      expect(JSON.stringify(def.exit.condition)).toContain('"minutes_held"');
      expect(JSON.stringify(def.exit.condition)).toContain('"300"');
    }
  });
});

describe('standings across the universe in an event (N981)', () => {
  const ids = Array.from(
    { length: 60 },
    (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  );
  const bars = new Map(ids.map((s, i) => [s, walk(1_000 + i * 7, '2017-01-03', 220, 50 + i)]));
  const refs = new Map(
    ids.map((s, i) => [s, { symbol: `S${i}`, assetClass: 'stock', lotSize: '1' } as InstrumentRef]),
  );
  const ret1 = {
    kind: 'metric',
    id: id(),
    metric: 'return_days',
    params: { lookbackDays: 1, skipDays: 0 },
    instrumentId: C,
  } as const;
  const tenth = (op: string): ConditionGroup =>
    all({ kind: 'comparison', id: id(), left: ret1, operator: op } as ConditionNode);
  const base = (target: string, event: ConditionGroup): LabEventMarkInput => ({
    event,
    target,
    bars: new Map([[target, bars.get(target)!]]),
    instruments: new Map([[target, refs.get(target)!]]),
    from: '2017-03-01',
    to: '2017-10-31',
    count: 'every',
    cooldown: 0,
  });
  // Stock 7 is not a member before July.
  const member = (s: string) => (day: string) => s !== ids[7] || day >= '2017-07-01';
  const reads = labEventCrossReads(
    ids.map((s) => ({
      id: s,
      values: labEventMetricValues(
        base(s, tenth('top_tenth')),
        labEventCrossMetrics(tenth('top_tenth')),
      ),
      member: member(s),
    })),
  );

  it('places each stock as the group strategies’ standings pass does, on every day', () => {
    const view = new MarketView(new Map(ids.map((s) => [seriesKey(src(s)), bars.get(s)!])));
    const key = crossKey(ret1);
    let checked = 0;
    for (const b of bars.get(ids[0]!)!) {
      const day = nyDate(b.start);
      if (day < '2017-03-01' || day > '2017-10-31') continue;
      view.advance(Date.parse(b.end));
      const members = ids.filter((s) => member(s)(day));
      const app = computeCrossStandings([ret1], members, view).get(key)!;
      for (const s of ids) expect(reads(s)(key, day)).toEqual(app.get(s));
      checked++;
    }
    expect(checked).toBeGreaterThan(150);
  });

  it('marks a stock on the days it is in the top or bottom tenth, and never when not a member', () => {
    const key = crossKey(ret1);
    for (const op of ['top_tenth', 'bottom_tenth'] as const) {
      let marks = 0;
      for (const s of ids) {
        const m = markLabEvents({ ...base(s, tenth(op)), cross: reads(s) });
        for (const t of m.marks) {
          const p = reads(s)(key, nyDate(new Date(t)))!;
          expect(op === 'top_tenth' ? p.fraction >= 0.9 : p.fraction < 0.1).toBe(true);
          if (s === ids[7]) expect(nyDate(new Date(t)) >= '2017-07-01').toBe(true);
        }
        marks += m.marks.length;
      }
      // About a tenth of 60 stocks a day: 6 a day over ~170 days.
      expect(marks).toBeGreaterThan(800);
      expect(marks).toBeLessThan(1_300);
    }
  });
});

describe('earnings as events (N981)', () => {
  const s = '00000000-0000-4000-8000-000000000901';
  const bars = walk(4_242, '2018-01-02', 200, 80);
  const event = (op: 'gte' | 'lte', v: string): ConditionGroup =>
    all({
      kind: 'comparison',
      id: id(),
      left: { kind: 'metric', id: id(), metric: 'earnings_reaction', params: {}, instrumentId: C },
      operator: op,
      right: { kind: 'constant', id: id(), value: v },
    } as ConditionNode);
  const close = (day: string) => Number(bars.find((b) => nyDate(b.start) === day)!.close);
  const days = bars.map((b) => nyDate(b.start));
  // Releases on four days; the reaction day and its move against the close before.
  const releases = new Map([
    [days[30]!, 'before_open'],
    [days[60]!, 'after_close'],
    [days[90]!, 'during_session'],
    [days[120]!, 'after_close'],
  ] as const);
  const reactions = [
    [days[30]!, close(days[30]!) / close(days[29]!) - 1],
    [days[61]!, close(days[61]!) / close(days[60]!) - 1],
    [days[90]!, close(days[90]!) / close(days[89]!) - 1],
    [days[121]!, close(days[121]!) / close(days[120]!) - 1],
  ] as const;
  const input = (e: ConditionGroup): LabEventMarkInput => ({
    event: e,
    target: s,
    bars: new Map([[s, bars]]),
    instruments: new Map([
      [s, { symbol: 'E1', assetClass: 'stock', lotSize: '1' } as InstrumentRef],
    ]),
    from: '2018-01-02',
    to: '2018-12-31',
    count: 'first',
    cooldown: 0,
    earnings: releases,
  });

  it('marks the first close after each release whose move passes, on the first bar', () => {
    // 0 on other days: "≥ a small rise" or "≤ a small fall" is false there.
    for (const [op, v] of [
      ['gte', '0.000001'],
      ['lte', '-0.000001'],
    ] as const) {
      const want = reactions
        .filter(([, r]) => (op === 'gte' ? r >= Number(v) : r <= Number(v)))
        .map(([d]) => d);
      const got = markLabEvents(input(event(op, v))).marks.map((t) => nyDate(new Date(t)));
      expect(got).toEqual(want);
    }
    // Each release reacts once: the four moves split between the two sides.
    const both = ['gte', 'lte'].map(
      (op) =>
        markLabEvents(input(event(op as 'gte', op === 'gte' ? '0.000001' : '-0.000001'))).marks
          .length,
    );
    expect(both[0]! + both[1]!).toBe(4);
  });

  it('reads nothing without the releases', () => {
    const plain: LabEventMarkInput = { ...input(event('gte', '0.05')) };
    delete plain.earnings;
    const m = markLabEvents(plain);
    expect(m.marks).toEqual([]);
    expect(m.unknownSteps).toBe(m.steps);
  });
});
