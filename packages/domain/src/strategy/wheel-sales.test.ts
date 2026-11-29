import { describe, expect, it } from 'vitest';
import { wheelAttribution, wheelSalesFromFills, type WheelFill } from './wheel-sales';

const SPY = 'spy';
const opt = (right: 'put' | 'call', strike: string) => ({
  right,
  strike,
  expiry: '2026-12-31',
  underlyingId: SPY,
});
const fill = (
  f: Partial<WheelFill> & Pick<WheelFill, 'intentId' | 'instrumentId' | 'at'>,
): WheelFill => ({
  direction: 'buy',
  side: 'buy',
  quantity: 1,
  price: 0,
  fee: 0,
  kind: 'trade',
  multiplier: 100,
  option: null,
  ...f,
});

/** F1 then F2: a put assigned at 730, a call sold against the shares and called away at 745. */
const cycle = (callStrike: string) => [
  fill({
    intentId: 'p1',
    instrumentId: 'put730',
    at: '2026-12-01T15:00:00Z',
    direction: 'sell',
    side: 'sell_short',
    price: 2.5,
    fee: 0.65,
    option: opt('put', '730'),
  }),
  fill({
    intentId: 'a1',
    instrumentId: 'put730',
    at: '2026-12-31T21:00:00Z',
    kind: 'assignment',
    side: 'buy_to_cover',
    option: opt('put', '730'),
  }),
  fill({
    intentId: 'a2',
    instrumentId: SPY,
    at: '2026-12-31T21:00:00Z',
    kind: 'assignment',
    quantity: 100,
    price: 730,
    multiplier: 1,
  }),
  fill({
    intentId: 'c1',
    instrumentId: `call${callStrike}`,
    at: '2027-01-04T15:00:00Z',
    direction: 'sell',
    side: 'sell_short',
    price: 1.6,
    option: opt('call', callStrike),
  }),
  fill({
    intentId: 'a3',
    instrumentId: `call${callStrike}`,
    at: '2027-02-05T21:00:00Z',
    kind: 'assignment',
    side: 'buy_to_cover',
    option: opt('call', callStrike),
  }),
  fill({
    intentId: 'a4',
    instrumentId: SPY,
    at: '2027-02-05T21:00:00Z',
    kind: 'assignment',
    direction: 'sell',
    side: 'sell',
    quantity: 100,
    price: callStrike,
    multiplier: 1,
  }),
];

describe('wheel sales and attribution (N407, N408)', () => {
  it('F1/F2: a put assigned, a call called away above cost', () => {
    const sales = wheelSalesFromFills(cycle('745'));
    expect(sales.map((s) => [s.right, s.status, s.premium, s.sharePl])).toEqual([
      ['put', 'assigned', '249.35', null],
      ['call', 'called_away', '160.00', '1500.00'],
    ]);
    expect(sales[1]?.shareBasis).toBe('730.0000');
    expect(wheelAttribution(sales)).toMatchObject({
      putPremium: '249.35',
      callPremium: '160.00',
      shareLeg: '1500.00',
      total: '1909.35',
      assigned: 1,
      calledAway: 1,
    });
  });

  it('F3 floor off: called away at 714 loses $1,600 on the shares', () => {
    const sales = wheelSalesFromFills(cycle('714'));
    expect(sales[1]?.sharePl).toBe('-1600.00');
  });

  it('expired, bought back and still open', () => {
    const sales = wheelSalesFromFills([
      fill({
        intentId: 'p1',
        instrumentId: 'k1',
        at: '2026-12-01T15:00:00Z',
        direction: 'sell',
        side: 'sell_short',
        quantity: 2,
        price: 2,
        option: opt('put', '700'),
      }),
      fill({
        intentId: 'e1',
        instrumentId: 'k1',
        at: '2026-12-31T21:00:00Z',
        kind: 'expiry',
        side: 'buy_to_cover',
        quantity: 2,
        option: opt('put', '700'),
      }),
      fill({
        intentId: 'p2',
        instrumentId: 'k2',
        at: '2027-01-02T15:00:00Z',
        direction: 'sell',
        side: 'sell_short',
        price: 3,
        option: opt('put', '705'),
      }),
      fill({
        intentId: 'b2',
        instrumentId: 'k2',
        at: '2027-01-20T15:00:00Z',
        side: 'buy_to_cover',
        price: 0.5,
        fee: 0.65,
        option: opt('put', '705'),
      }),
      fill({
        intentId: 'p3',
        instrumentId: 'k3',
        at: '2027-01-20T15:05:00Z',
        direction: 'sell',
        side: 'sell_short',
        quantity: 2,
        price: 2.2,
        option: opt('put', '705'),
      }),
      fill({
        intentId: 'b3',
        instrumentId: 'k3',
        at: '2027-01-25T15:05:00Z',
        side: 'buy_to_cover',
        price: 1,
        option: opt('put', '705'),
      }),
    ]);
    expect(sales.map((s) => [s.status, s.open, s.closeCost])).toEqual([
      ['expired', '0', '0.00'],
      ['bought_back', '0', '50.65'],
      ['open', '1', '100.00'],
    ]);
    expect(wheelAttribution(sales)).toMatchObject({
      putPremium: '1140.00',
      buyBacks: '150.65',
      total: '989.35',
    });
  });
});
