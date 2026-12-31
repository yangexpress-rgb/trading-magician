import {
  CONTEXT_INSTRUMENT_ID,
  nyDate,
  regularSession,
  tradingDays,
  type Bar,
  type ConditionGroup,
  type ConditionNode,
  type Expr,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import type { InstrumentRef } from './data';
import { labEventBacktestEntries, markLabEvents, type LabEventMarkInput } from './lab-events';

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
