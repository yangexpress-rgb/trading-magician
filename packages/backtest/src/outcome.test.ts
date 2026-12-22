import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
import {
  isRejectionWarning,
  runOutcome,
  storedOutcome,
  summaryOutcome,
  type RunOutcome,
} from './outcome';
import {
  A,
  close,
  compare,
  constant,
  dailyBars,
  INSTRUMENTS,
  inputs,
  leg,
  loaded,
  strategy,
} from './test-utils';

/**
 * N766 (spec Dec 18 Q1): S00041's Dec 18 run sent $25,000 orders into a
 * $10,000 back test account, made 0 fills and read as "0%".
 */
const FROM = '2024-03-04';
const bars = dailyBars(FROM, [
  [99, 99, 99, 99],
  [101, 101, 101, 101], // Entry turns true here
  [100, 103, 99, 102],
  [98, 98, 98, 98],
  [110, 110, 99, 99],
]);

function run(notional: string, capital: string) {
  const def = strategy(
    compare(close(A), 'gt', constant('100')),
    [leg('buy', { quantity: { type: 'notional', value: notional, rounding: 'down' } })],
    compare(close(A), 'lt', constant('99')),
    [leg('sell', { side: 'sell', quantity: { type: 'units', value: '1000', rounding: 'down' } })],
  );
  def.risk = { ...def.risk, maxOrderNotional: '100000', maxStrategyExposure: '100000' };
  return simulate({
    definition: def,
    instruments: INSTRUMENTS,
    inputs: inputs('2024-03-04', '2024-03-08', { initialCapital: capital }),
    data: loaded({ [A]: bars }),
  });
}

describe('runOutcome (N766)', () => {
  it('flags a $25k order in a $10k account: no trades, orders rejected for buying power', () => {
    const r = run('25000', '10000');
    expect(r.metrics.fills).toBe(0);
    const o = runOutcome(r);
    expect(o.outcome).toBe('orders_rejected');
    expect(o.flags).toEqual(['no_trades', 'orders_rejected']);
    expect(o.rejected).toEqual([{ code: 'buying_power', count: 1 }]);
    expect(o.reason).toBe('0 trades — orders rejected for buying power');
  });

  it('leaves a normal run unflagged, with no reason (no banner)', () => {
    const r = run('1000', '10000');
    expect(r.metrics.fills).toBeGreaterThan(0);
    const o = runOutcome(r);
    expect(o).toEqual({ outcome: 'traded', flags: [], rejected: [], reason: null });
  });

  it('reads refusals from warnings when a result keeps no order list', () => {
    const o = runOutcome({
      metrics: { fills: 3 },
      warnings: [
        { code: 'data:VIX: note', message: 'note', count: 1 },
        { code: 'risk_exposure', message: 'x', count: 2 },
      ],
    });
    expect(o.outcome).toBe('orders_rejected');
    expect(o.flags).toEqual(['orders_rejected']);
    expect(o.reason).toBe('2 orders rejected for the maximum strategy exposure');
  });

  it('does not read bars with missing data as orders refused for a stale price', () => {
    const missing = { code: 'stale_data', message: 'Some bars were missing', count: 37 };
    const o = runOutcome({ metrics: { fills: 3 }, warnings: [missing], orders: [] });
    expect(o).toEqual({ outcome: 'traded', flags: [], rejected: [], reason: null });
    expect(isRejectionWarning('stale_data')).toBe(false);
  });

  it('corrects outcomes stored while those bars counted as refusals', () => {
    const stale = { code: 'stale_data', count: 37 };
    const stored = (rejected: RunOutcome['rejected']): RunOutcome => ({
      outcome: 'orders_rejected',
      flags: ['orders_rejected'],
      rejected,
      reason: 'old words',
    });
    expect(storedOutcome(stored([stale]), { fills: 3 })).toEqual({
      outcome: 'traded',
      flags: [],
      rejected: [],
      reason: null,
    });
    expect(storedOutcome(stored([stale]), { fills: 0 }).reason).toBe('0 trades — no order filled');
    expect(
      storedOutcome(stored([stale, { code: 'buying_power', count: 2 }]), { fills: 3 }).reason,
    ).toBe('2 orders rejected for buying power');
    const right = stored([{ code: 'buying_power', count: 2 }]);
    expect(storedOutcome(right, { fills: 3 })).toBe(right);
  });

  it('names a run with no fills and no refusals', () => {
    const o = runOutcome({ metrics: { fills: 0 }, warnings: [], orders: [] });
    expect(o.outcome).toBe('no_trades');
    expect(o.reason).toBe('0 trades — no order filled');
  });

  it('old summaries read from their fill count alone', () => {
    expect(summaryOutcome({ fills: 0 }).outcome).toBe('no_trades');
    expect(summaryOutcome({ fills: 2 })).toEqual({
      outcome: 'traded',
      flags: [],
      rejected: [],
      reason: null,
    });
  });
});
