import {
  CONTEXT_INSTRUMENT_ID,
  createDefinition,
  DEFAULT_TRIGGER,
  scheduleFrom,
  sequentialIds,
  type Bar,
  type Comparison,
  type PlannedOrder,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
import { NO_LEVERAGE_ASSUMPTION } from './inputs';
import { closes, dailyBars, inputs, loaded } from './test-utils';
import type { InstrumentRef } from './index';

/**
 * N728 (S00393/S00394 diagnosis, 2026-12-15): a group whose Entry reads "this
 * stock" decides several $10,000 buys on one close with $10,000 of equity.
 * Opening orders not yet filled count against buying power, so only one fills;
 * and the Entry log counts the member checks the decision actually read.
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const N = 5;
const ids = Array.from({ length: N }, (_, k) => uuid(0xa00 + k));
const INSTRUMENTS = new Map<string, InstrumentRef>(
  ids.map((id, k) => [id, { symbol: `M${k}`, assetClass: 'stock', lotSize: '1' }]),
);
const FROM = '2025-01-02';
const DAYS = 20;
const bars = ids.map((_, k) =>
  closes(
    FROM,
    Array.from({ length: DAYS }, (_, t) => 50 + k * 10 + t * 0.25),
  ),
);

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
const leg = (id: string, partial: Partial<PlannedOrder> = {}): PlannedOrder => ({
  id,
  legLabel: id,
  instrumentId: CONTEXT_INSTRUMENT_ID,
  accountId: ACCOUNT,
  side: 'buy',
  quantity: { type: 'notional', value: '10000', rounding: 'down' },
  orderType: 'market',
  timeInForce: 'day',
  timing: { mode: 'immediate' },
  ...partial,
});

function fixture(entry: Comparison): StrategyDefinition {
  const def = createDefinition(sequentialIds('n728'));
  delete def.risk.trailingStopPct;
  def.risk = {
    ...def.risk,
    maxOrderNotional: '10000',
    maxStrategyExposure: '100000',
    maxActiveOrders: 20,
    dailyLossLimit: '3000',
  };
  def.trade = { kind: 'group', universe: { type: 'list', instrumentIds: ids } };
  def.entry.condition = { kind: 'group', id: 'e', op: 'and', negate: false, children: [entry] };
  def.entry.trigger = { ...DEFAULT_TRIGGER };
  def.entry.orders = [leg('buy-each')];
  def.entry.schedule = scheduleFrom('daily');
  def.exit.condition = {
    kind: 'group',
    id: 'x',
    op: 'or',
    negate: false,
    children: [closeVs('never', 'lt', '0')],
  };
  def.exit.trigger = { ...DEFAULT_TRIGGER };
  def.exit.orders = [leg('close-each', { side: 'close' })];
  return def;
}

const run = (def: StrategyDefinition) =>
  simulate({
    definition: def,
    instruments: INSTRUMENTS,
    inputs: inputs(FROM, '2025-01-30', { initialCapital: '10000' }),
    data: loaded(Object.fromEntries(ids.map((id, k) => [id, bars[k] as Bar[]]))),
    members: ids,
  });

describe('a day of group buys commits its cash once (N728)', () => {
  const r = run(fixture(closeVs('always', 'gt', '0')));

  it('fills at most one $10,000 buy on $10,000 of equity, rejecting the rest for buying power', () => {
    const buys = r.fills.filter((f) => f.side === 'buy');
    expect(buys).toHaveLength(1);
    const byDay = new Map<string, number>();
    for (const f of buys) byDay.set(f.time.slice(0, 10), (byDay.get(f.time.slice(0, 10)) ?? 0) + 1);
    for (const n of byDay.values()) expect(n).toBeLessThanOrEqual(1);
    expect(
      (r.orders ?? []).some((o) => o.outcome === 'rejected' && o.reason === 'buying_power'),
    ).toBe(true);
  });

  it('never holds more than equity, so average exposure stays at or under 100%', () => {
    for (const p of r.equity) {
      expect(new Decimal(p.cash).gte(0)).toBe(true);
      expect(new Decimal(p.grossExposure).lte(new Decimal(p.equity))).toBe(true);
    }
    expect(Number(r.metrics.averageExposurePct)).toBeLessThanOrEqual(100);
  });

  it('states the no-leverage rule as enforced', () => {
    expect(r.assumptions).toContain(NO_LEVERAGE_ASSUMPTION);
  });

  it('logs Entry per member check with the member bound, and counts what it counts', () => {
    const entry = r.conditions?.entry;
    expect(entry?.perMember).toBeDefined();
    // Every selected member checked on every scheduled day; all true, none unknown.
    expect(entry?.unknownBars).toBe(0);
    expect(entry?.trueBars).toBe(entry?.evaluated);
    expect(entry?.evaluated).toBe(N * (entry?.perMember?.days ?? 0));
    for (const c of entry?.comparisons ?? []) expect(c.unknownBars).toBe(0);
    // Fired counts members entered: one cycle per member decided.
    expect(entry?.fired).toBe(r.trades.length);
    const fired = entry?.bars.filter((b) => b.outcome === 'fired') ?? [];
    expect(fired.every((b) => b.instrumentId && b.cycle !== undefined)).toBe(true);
    expect(fired.every((b) => b.checks.every((c) => c.truth === true))).toBe(true);
  });
});

describe('an Entry that can never be true (N728 decisive test)', () => {
  it('enters nothing, and the log says each member check was false', () => {
    const r = run(fixture(closeVs('never-true', 'lt', '-1')));
    expect(r.trades).toHaveLength(0);
    expect(r.orders).toHaveLength(0);
    expect(r.fills).toHaveLength(0);
    const entry = r.conditions?.entry;
    expect(entry?.fired).toBe(0);
    expect(entry?.trueBars).toBe(0);
    expect(entry?.unknownBars).toBe(0);
    expect(entry?.falseBars).toBe(entry?.evaluated);
    expect(entry?.evaluated).toBeGreaterThan(0);
  });
});

describe('the fill respects equity too (N728)', () => {
  it('cuts a buy that gapped up past the cash left, naming buying power', () => {
    const [a, b] = ids as [string, string];
    const def = fixture(closeVs('always', 'gt', '0'));
    def.trade = { kind: 'group', universe: { type: 'list', instrumentIds: [a, b] } };
    def.entry.orders = [
      leg('buy-each', { quantity: { type: 'units', value: '50', rounding: 'down' } }),
    ];
    delete def.risk.priceCollarPct;
    // Both decided at the first close at $100 (50 shares each = all $10,000); B opens at $120.
    const flat = (v: number) => [v, v, v, v] as const;
    const r = simulate({
      definition: def,
      instruments: INSTRUMENTS,
      inputs: inputs(FROM, '2025-01-10', { initialCapital: '10000' }),
      data: loaded({
        [a]: dailyBars(FROM, [flat(100), flat(100), flat(100), flat(100)]),
        [b]: dailyBars(FROM, [flat(100), [120, 120, 120, 120], flat(120), flat(120)]),
      }),
      members: [a, b],
    });
    const buys = r.fills.filter((f) => f.side === 'buy');
    expect(buys.map((f) => f.symbol).sort()).toEqual(['M0', 'M1']);
    const cut = (r.orders ?? []).find((o) => o.sizedAtFill?.cappedBy === 'buying_power');
    expect(cut).toBeDefined();
    for (const p of r.equity) expect(new Decimal(p.cash).gte(0)).toBe(true);
  });
});
