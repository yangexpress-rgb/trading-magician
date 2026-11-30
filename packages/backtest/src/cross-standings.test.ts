import {
  CONTEXT_INSTRUMENT_ID,
  createDefinition,
  DEFAULT_TRIGGER,
  scheduleFrom,
  sequentialIds,
  type Bar,
  type Comparison,
  type MetricExpr,
  type PlannedOrder,
  type StrategyDefinition,
} from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
import { closes, inputs, loaded } from './test-utils';
import type { InstrumentRef } from './index';

/**
 * Quintiles across a group in the back tester (N441, ADR 0130 Phase 2): the
 * filter's top quintile is the miner's, ranked over every member that day.
 * Sixty members rise at rates in member order, so the 1-month return's top
 * quintile is the last twelve (rank ÷ 60 ≥ 0.8 from member 48).
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const N = 60;
const ids = Array.from({ length: N }, (_, k) => uuid(0x900 + k));
const sym = (k: number) => `Q${String(k).padStart(2, '0')}`;
const INSTRUMENTS = new Map<string, InstrumentRef>(
  ids.map((id, k) => [id, { symbol: sym(k), assetClass: 'stock', lotSize: '1' }]),
);
const FROM = '2025-01-02';
const DAYS = 40;
const bars = ids.map((_, k) =>
  closes(
    FROM,
    Array.from(
      { length: DAYS },
      (_, t) => Math.round(100 * (1 + 0.001 * (k + 1)) ** t * 100) / 100,
    ),
  ),
);

const ret: MetricExpr = {
  kind: 'metric',
  id: 'ret',
  metric: 'return',
  params: { lookbackMonths: '1', skipMonths: '0' },
  instrumentId: CONTEXT_INSTRUMENT_ID,
};
const standing = (operator: Comparison['operator']): Comparison => ({
  kind: 'comparison',
  id: 'st',
  left: ret,
  operator,
});
const leg = (id: string, partial: Partial<PlannedOrder> = {}): PlannedOrder => ({
  id,
  legLabel: id,
  instrumentId: CONTEXT_INSTRUMENT_ID,
  accountId: ACCOUNT,
  side: 'buy',
  quantity: { type: 'pct_equity', value: '1', rounding: 'down' },
  orderType: 'market',
  timeInForce: 'day',
  timing: { mode: 'immediate' },
  ...partial,
});

function fixture(operator: Comparison['operator'] = 'top_quintile'): StrategyDefinition {
  const def = createDefinition(sequentialIds('q'));
  delete def.risk.trailingStopPct;
  def.entry.trigger = { ...DEFAULT_TRIGGER };
  def.exit.trigger = { ...DEFAULT_TRIGGER };
  def.risk = {
    ...def.risk,
    maxOrderNotional: '1000000',
    maxStrategyExposure: '1000000',
    maxActiveOrders: 100,
    dailyLossLimit: '50000',
    maxInstrumentsHeld: 20,
  };
  def.trade = {
    kind: 'group',
    universe: { type: 'list', instrumentIds: ids },
    filter: { kind: 'group', id: 'f', op: 'and', negate: false, children: [standing(operator)] },
  };
  def.entry.orders = [leg('buy-each')];
  def.exit.orders = [leg('close-each', { side: 'close' })];
  def.exit.rules = [{ kind: 'leftGroup', id: 'left' }];
  def.entry.schedule = scheduleFrom('daily');
  return def;
}

const run = (def: StrategyDefinition, data = bars) =>
  simulate({
    definition: def,
    instruments: INSTRUMENTS,
    inputs: inputs(FROM, '2025-02-28'),
    data: loaded(Object.fromEntries(ids.map((id, k) => [id, data[k] as Bar[]]))),
    members: ids,
  });

const passingOnFirstRankedDay = (r: ReturnType<typeof run>) => {
  const round = (r.selections?.rounds ?? []).find((x) => x.rows.some((row) => row[2] === true));
  return round?.rows.filter((row) => row[2] === true).map((row) => row[0]);
};

describe('quintiles across a group in the back tester (N441)', () => {
  it('passes exactly the top quintile of the universe that day', () => {
    const r = run(fixture());
    expect(passingOnFirstRankedDay(r)).toEqual(Array.from({ length: 12 }, (_, i) => sym(48 + i)));
    const bought = new Set(r.fills.filter((f) => f.side === 'buy').map((f) => f.symbol));
    expect([...bought].sort()).toEqual(Array.from({ length: 12 }, (_, i) => sym(48 + i)));
  });

  it('passes exactly the bottom quintile for bottom_quintile', () => {
    expect(passingOnFirstRankedDay(run(fixture('bottom_quintile')))).toEqual(
      Array.from({ length: 12 }, (_, i) => sym(i)),
    );
  });

  it('places nobody when fewer than 50 members have a value that day (unknown, not false)', () => {
    // Eleven members have only one bar: no 1-month return, 49 known.
    const thin = bars.map((b, k) => (k < 11 ? b.slice(0, 1) : b));
    const r = run(fixture(), thin);
    expect(r.fills.filter((f) => f.side === 'buy')).toEqual([]);
    for (const round of r.selections?.rounds ?? [])
      for (const row of round.rows) expect(row[2]).not.toBe(true);
  });
});
