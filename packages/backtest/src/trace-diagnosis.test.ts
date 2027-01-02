import {
  CONTEXT_INSTRUMENT_ID,
  createDefinition,
  DEFAULT_TRIGGER,
  scheduleFrom,
  sequentialIds,
  type Bar,
  type Comparison,
  type StrategyDefinition,
} from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
import { dailyBars, inputs, loaded } from './test-utils';
import {
  entryRemovals,
  leftBehind,
  pickTrades,
  resultSources,
  timingCurve,
  traceRemovals,
  type InstrumentRef,
} from './index';

/**
 * Strategy Tune slice 1c (N998, ADR 0259): the diagnosis of a traced group run, from its
 * trades (timing curves, what it left behind, where the result comes from) and the runs with
 * each Entry comparison taken out.
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const ids = [0, 1, 2].map((k) => uuid(0xc00 + k));
const SPY = uuid(0xcff);
const INSTRUMENTS = new Map<string, InstrumentRef>([
  ...ids.map((id, k) => [id, { symbol: `D${k}`, assetClass: 'stock', lotSize: '1' }] as const),
  [SPY, { symbol: 'SPY', assetClass: 'etf', lotSize: '1' }],
]);
const FROM = '2025-01-02';
const DAYS = 40;
// Each member zigzags: up 1% then down 0.5% on alternate sessions; it opens half way.
const path = (base: number) => {
  const closes: number[] = [];
  let c = base;
  for (let t = 0; t < DAYS; t++) {
    c = t === 0 ? base : c * (t % 2 ? 1.01 : 0.995);
    closes.push(c);
  }
  return closes.map((c, t) => {
    const prev = t === 0 ? c : (closes[t - 1] as number);
    const o = (prev + c) / 2;
    return [o, Math.max(o, c), Math.min(o, c), c] as const;
  });
};
const bars = ids.map((_, k) => dailyBars(FROM, path(50 + k * 10)));
const spy = dailyBars(FROM, path(400));

const thisClose = {
  kind: 'market',
  id: 'c',
  field: 'close',
  offset: 0,
  instrumentId: CONTEXT_INSTRUMENT_ID,
  interval: '1d',
  adjustment: 'split_and_dividend',
  session: 'regular',
} as const;
const closeVs = (id: string, operator: Comparison['operator'], value: string): Comparison => ({
  kind: 'comparison',
  id,
  left: { ...thisClose, id: `${id}-l` },
  operator,
  right: { kind: 'constant', id: `${id}-r`, value },
});

function fixture(op: 'and' | 'or' = 'and'): StrategyDefinition {
  const def = createDefinition(sequentialIds('n998c'));
  delete def.risk.trailingStopPct;
  def.risk = {
    ...def.risk,
    maxOrderNotional: '10000',
    maxStrategyExposure: '100000',
    maxActiveOrders: 20,
    dailyLossLimit: '5000',
  };
  def.trade = { kind: 'group', universe: { type: 'list', instrumentIds: ids } };
  def.entry.condition = {
    kind: 'group',
    id: 'e',
    op,
    negate: false,
    children: [closeVs('above', 'gt', '55'), closeVs('below', 'lt', '1000')],
  };
  def.entry.trigger = { ...DEFAULT_TRIGGER };
  def.entry.orders = [
    {
      id: 'buy-each',
      legLabel: 'buy-each',
      instrumentId: CONTEXT_INSTRUMENT_ID,
      accountId: ACCOUNT,
      side: 'buy',
      quantity: { type: 'notional', value: '2000', rounding: 'down' },
      orderType: 'market',
      timeInForce: 'day',
      timing: { mode: 'immediate' },
    },
  ];
  def.entry.schedule = scheduleFrom('daily');
  // Exit on the first check after the entry: each trade holds one session or two.
  def.exit.condition = {
    kind: 'group',
    id: 'x',
    op: 'or',
    negate: false,
    children: [closeVs('always', 'gt', '0')],
  };
  def.exit.trigger = { ...DEFAULT_TRIGGER };
  def.exit.orders = [
    {
      id: 'close-each',
      legLabel: 'close-each',
      instrumentId: CONTEXT_INSTRUMENT_ID,
      accountId: ACCOUNT,
      side: 'close',
      quantity: { type: 'notional', value: '2000', rounding: 'down' },
      orderType: 'market',
      timeInForce: 'day',
      timing: { mode: 'immediate' },
    },
  ];
  return def;
}

const simulation = (def: StrategyDefinition) => ({
  definition: def,
  instruments: INSTRUMENTS,
  inputs: inputs(FROM, '2025-02-27', { initialCapital: '10000', trace: true }),
  data: loaded({
    ...Object.fromEntries(ids.map((id, k) => [id, bars[k] as Bar[]])),
    [SPY]: spy,
  }),
  members: ids,
});

describe('a traced group run’s trades (slice 1c)', () => {
  const def = fixture();
  const r = simulate(simulation(def));
  const trades = r.traceTrades ?? [];
  const closed = trades.filter((t) => t.sessions !== null);

  it('lists each trade with its timing shifts, SPY beside it and what it left behind', () => {
    expect(r.groupTrace).toBeDefined();
    expect(closed.length).toBeGreaterThan(5);
    // Only D1 and D2 pass "above 55".
    expect(new Set(trades.map((t) => t.symbol))).toEqual(new Set(['D1', 'D2']));
    const t = closed.find((x) => x.shifts.entry[0] !== null);
    expect(t).toBeDefined();
    expect(t?.shifts.entry).toHaveLength(7);
    // Shift 0 of the entry and of the exit is the same real trade, open to open.
    expect(t?.shifts.entry[3]).toBeCloseTo(t?.shifts.exit[3] as number, 6);
    expect(t?.spy).toBeCloseTo(t?.shifts.spyEntry[3] as number, 6);
    // SPY zigzags the same way from its own level, so the same span's returns match D's.
    expect(t?.spy).toBeCloseTo(t?.shifts.entry[3] as number, 2);
    // An entry moved past the exit can't be read.
    expect(t?.shifts.entry[6]).toBeNull();
    expect(t?.best).toBeGreaterThanOrEqual(t?.worst as number);
    expect(t?.after).toHaveLength(3);
    expect(t?.decided).not.toBeNull();
  });

  it('draws the timing curves over the same trades, earlier entries marked as hindsight', () => {
    const entry = timingCurve(closed, 'entry');
    expect(entry.map((p) => p.shift)).toEqual([-3, -2, -1, 0, 1, 2, 3]);
    expect(entry.filter((p) => p.hindsight).map((p) => p.shift)).toEqual([-3, -2, -1]);
    const exit = timingCurve(closed, 'exit');
    expect(exit.every((p) => !p.hindsight)).toBe(true);
    expect(exit[3]?.trades).toBe(closed.length);
    expect(exit[3]?.changePct).toBe(0);
    expect(exit[3]?.changeLessSpyPct).toBe(0);
    // A later exit reads every trade; an earlier one only those held long enough.
    expect(exit[4]?.trades).toBeGreaterThan(exit[0]?.trades as number);
  });

  it('says what the trades left behind and where the result comes from', () => {
    const left = leftBehind(closed);
    expect(left.trades).toBe(closed.length);
    expect(left.givenUpPct).toBeGreaterThanOrEqual(0);
    const where = resultSources(closed);
    expect(where.years.map((y) => y.label)).toEqual(['2025']);
    expect(where.lengths.reduce((n, l) => n + l.trades, 0)).toBe(closed.length);
    // No VIX joined off the Studio: no thirds.
    expect(where.vix).toBeNull();
    const vixed = closed.map((t, i) => ({ ...t, vix: 12 + (i % 9) }));
    expect(resultSources(vixed).vix?.reduce((n, v) => n + v.trades, 0)).toBe(closed.length);
    expect(pickTrades(closed, { without: ['2025'] })).toHaveLength(0);
  });
});

describe('Enter when with each comparison taken out (slice 1c, item 2)', () => {
  it('takes out comparisons under "all of", and only lists those under "any of"', () => {
    const and = entryRemovals(fixture('and'));
    expect(and.map((r) => r.check)).toEqual(['above', 'below']);
    expect(and.every((r) => r.definition)).toBe(true);
    const or = entryRemovals(fixture('or'));
    expect(or.every((r) => !r.definition && r.skipped)).toBe(true);
  });

  it('runs once per comparison taken out, in the traced run’s job', () => {
    const sim = simulation(fixture());
    const base = simulate(sim);
    const cut = traceRemovals(sim);
    expect(cut).toHaveLength(2);
    const noAbove = cut.find((c) => c.check === 'above');
    // Without "above 55" D0 trades too.
    expect(noAbove?.trades).toBeGreaterThan(
      base.trades.filter((t) => t.status === 'closed').length,
    );
    const noBelow = cut.find((c) => c.check === 'below');
    expect(noBelow?.trades).toBe(base.trades.filter((t) => t.status === 'closed').length);
  });
});
