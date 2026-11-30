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
import type { PlannedOrder } from '@tm/domain';

/**
 * N458: a dollar-amount leg buys its money's worth at the fill price, and
 * Maximum order size and Maximum strategy exposure hold at the fill as well as
 * at the decision. The S00041-ED case: decided at a $690.68 close, filled after
 * a weekend gap at $724.295 + 5 bps slippage = $724.6571.
 */

const FROM = '2026-11-18';
/** Entry fires at the second close (690.68 > 685); the third bar opens at `open`. */
const bars = (open: number): Row[] => [
  [680, 680, 680, 680],
  [690.68, 690.68, 690.68, 690.68],
  [open, open + 5, open - 5, open],
  [open, open, open, open],
];

function run(quantity: PlannedOrder['quantity'], open: number, caps = true) {
  const def = strategy(
    compare(close(A), 'gt', constant('685')),
    [leg('buy-spy', { quantity })],
    compare(close(A), 'lt', constant('0')),
    [leg('sell-spy', { side: 'close' })],
  );
  if (caps) {
    def.risk.maxOrderNotional = '25000';
    def.risk.maxStrategyExposure = '25000';
  } else {
    delete def.risk.maxOrderNotional;
    delete def.risk.maxStrategyExposure;
  }
  const r = simulate({
    definition: def,
    instruments: INSTRUMENTS,
    inputs: inputs(FROM, '2026-11-24', { initialCapital: '100000' }),
    data: loaded({ [A]: dailyBars(FROM, bars(open)) }),
  });
  const order = r.orders!.find((o) => o.phase === 'entry')!;
  const fill = r.fills.find((f) => f.phase === 'entry')!;
  return { r, order, fill, value: Number(fill.quantity) * Number(fill.price) };
}

const dollars = { type: 'notional', value: '25000', rounding: 'down' } as const;

describe('dollar-amount legs are sized at the fill price (N458)', () => {
  it('buys $25,000 at the gapped fill price: 34 shares, not the 36 of the signal close', () => {
    const { order, fill, value } = run(dollars, 724.295);
    expect(fill.price).toBe('724.6571');
    expect(fill.quantity).toBe('34');
    expect(value).toBeLessThanOrEqual(25000);
    expect(value.toFixed(2)).toBe('24638.34');
    expect(order.quantity).toBe('34');
    expect(order.outcome).toBe('filled');
    expect(order.sizedAtFill).toEqual({
      amount: '25000',
      decisionPrice: '690.68',
      decisionQuantity: '36',
      fillPrice: '724.6571',
      quantity: '34',
    });
  });

  it('keeps the share count when the price barely moves', () => {
    const { order, fill } = run(dollars, 690.9);
    expect(fill.quantity).toBe('36');
    expect(order.sizedAtFill?.decisionQuantity).toBe('36');
    expect(order.sizedAtFill?.quantity).toBe('36');
  });

  it('buys more shares when the price gaps down, still within the amount', () => {
    const { fill, value } = run(dollars, 670);
    expect(fill.quantity).toBe('37');
    expect(value).toBeLessThanOrEqual(25000);
  });

  it('holds to the amount even with no risk limits set', () => {
    const { fill, value } = run(dollars, 724.295, false);
    expect(fill.quantity).toBe('34');
    expect(value).toBeLessThanOrEqual(25000);
  });
});

describe('quantity-defined legs (N458)', () => {
  it('fill their decided quantity when it fits the limits', () => {
    const units = run({ type: 'units', value: '30', rounding: 'down' }, 724.295);
    expect(units.fill.quantity).toBe('30');
    expect(units.order.sizedAtFill).toBeUndefined();
    const pct = run({ type: 'pct_equity', value: '20', rounding: 'down' }, 724.295);
    // 20% of $100,000 at the $690.68 decision close: 28 shares, unchanged at the fill.
    expect(pct.fill.quantity).toBe('28');
    expect(pct.order.sizedAtFill).toBeUndefined();
  });

  it('are cut at the fill, and say so, when the gap takes them past a limit', () => {
    const { r, order, fill, value } = run(
      { type: 'units', value: '36', rounding: 'down' },
      724.295,
    );
    expect(fill.quantity).toBe('34');
    expect(value).toBeLessThanOrEqual(25000);
    expect(order.sizedAtFill).toEqual({
      decisionPrice: '690.68',
      decisionQuantity: '36',
      fillPrice: '724.6571',
      quantity: '34',
      cappedBy: 'max_order_size',
      capLimit: '25000',
    });
    expect(r.warnings.map((w) => w.code)).toContain('capped_at_fill');
  });

  it('fill as decided with no limits set', () => {
    const { fill } = run({ type: 'units', value: '36', rounding: 'down' }, 724.295, false);
    expect(fill.quantity).toBe('36');
  });
});
