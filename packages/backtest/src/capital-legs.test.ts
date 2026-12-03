import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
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
  type Row,
} from './test-utils';

/**
 * "% of initial capital" legs (initial capital brief v0.2 §3.2, check 1, ADR
 * 0148): a 25% leg at $10,000 is a $2,500 leg, sized at the fill price like
 * any dollar leg (N458), whatever the equity has become.
 */
const FROM = '2026-11-18';
const bars = (open: number): Row[] => [
  [680, 680, 680, 680],
  [690.68, 690.68, 690.68, 690.68],
  [open, open + 5, open - 5, open],
  [open, open, open, open],
];

describe('% of initial capital legs (check 1)', () => {
  it('targets $2,500 for 25% of $10,000 and lands at or under it at the fill price', () => {
    const def = strategy(
      compare(close(A), 'gt', constant('685')),
      [leg('buy-a', { quantity: { type: 'pct_capital', value: '25', rounding: 'down' } })],
      compare(close(A), 'lt', constant('0')),
      [leg('sell-a', { side: 'close' })],
    );
    def.initialCapital = '10000';
    const r = simulate({
      definition: def,
      instruments: INSTRUMENTS,
      inputs: inputs(FROM, '2026-11-24', { initialCapital: '10000' }),
      data: loaded({ [A]: dailyBars(FROM, bars(724.295)) }),
    });
    const order = r.orders!.find((o) => o.phase === 'entry')!;
    const fill = r.fills.find((f) => f.phase === 'entry')!;
    const value = Number(fill.quantity) * Number(fill.price);
    expect(order.sizedAtFill?.amount).toBe('2500');
    // 3 shares at the $690.68 signal close, 3 at the gapped $724.6571 fill.
    expect(fill.quantity).toBe('3');
    expect(value).toBeLessThanOrEqual(2500);
  });
});
