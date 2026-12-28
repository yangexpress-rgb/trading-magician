import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { pendingSettlements, type ContractFacts } from './reconcile';

const d = (v: number | string) => new Decimal(v);
const gap = (app: number, broker: number) => ({ app: d(app), broker: d(broker) });
const put: ContractFacts = {
  underlyingId: 'SPY',
  right: 'put',
  multiplier: d(100),
  expiry: '2026-12-31',
};
const call: ContractFacts = { ...put, right: 'call' };

describe('gaps an options run settles on its own pass (N932)', () => {
  it('takes an assigned put and the shares it delivered, beside a stock run holding the stock', () => {
    const gaps = new Map([
      ['P', gap(-1, 0)],
      ['SPY', gap(7, 107)],
    ]);
    expect(pendingSettlements(gaps, new Map([['P', put]]), '2026-12-28')).toEqual(
      new Set(['P', 'SPY']),
    );
  });
  it('takes a call-away the same way', () => {
    const gaps = new Map([
      ['C', gap(-1, 0)],
      ['SPY', gap(101, 1)],
    ]);
    expect(pendingSettlements(gaps, new Map([['C', call]]), '2026-12-28')).toEqual(
      new Set(['C', 'SPY']),
    );
  });
  it('leaves shares that do not match the contracts gone', () => {
    const gaps = new Map([
      ['P', gap(-1, 0)],
      ['SPY', gap(7, 106)],
    ]);
    expect(pendingSettlements(gaps, new Map([['P', put]]), '2026-12-28')).toEqual(new Set());
  });
  it('takes a contract gone on or after its expiry date with no shares, but not before', () => {
    const gaps = new Map([['P', gap(-1, 0)]]);
    expect(pendingSettlements(gaps, new Map([['P', put]]), '2026-12-31')).toEqual(new Set(['P']));
    expect(pendingSettlements(gaps, new Map([['P', put]]), '2026-12-30')).toEqual(new Set());
  });
  it('never takes a stock gap on its own', () => {
    expect(pendingSettlements(new Map([['SPY', gap(7, 8)]]), new Map(), '2026-12-28')).toEqual(
      new Set(),
    );
  });
});
