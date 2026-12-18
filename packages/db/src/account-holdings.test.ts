import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { buildHoldings, type HoldingsInput } from './account-holdings';
import { unrealizedOf } from './order-views';

const at = new Date('2026-12-02T16:30:00Z');
const refs: HoldingsInput['instruments'] = new Map([
  ['sqqq', { symbol: 'SQQQ', assetClass: 'equity', multiplier: '1' }],
  ['qqqc', { symbol: 'QQQ261231C00666000', assetClass: 'option', multiplier: '100' }],
  ['coin', { symbol: 'COIN', assetClass: 'equity', multiplier: '1' }],
]);
const mark = (price: string) => ({ price: new Decimal(price), at, stale: false });

describe('Account holdings (N514)', () => {
  it("lists the broker's positions at its price and value, largest first, with each share of equity", () => {
    const h = buildHoldings({
      broker: {
        at,
        positions: [
          {
            instrumentId: 'sqqq',
            symbol: 'SQQQ',
            quantity: '284',
            averageCost: '42.70',
            price: '42.50',
            marketValue: '12070.00',
          },
          {
            instrumentId: 'qqqc',
            symbol: 'QQQ261231C00666000',
            quantity: '1',
            averageCost: '19.27',
            price: '20.10',
            marketValue: '2010.00',
          },
        ],
      },
      app: new Map([
        ['sqqq', new Decimal(284)],
        ['qqqc', new Decimal(1)],
      ]),
      instruments: refs,
      marks: new Map(),
      cash: new Decimal('85920'),
      equity: new Decimal('100000'),
    });
    expect(h.source).toBe('broker');
    expect(h.rows.map((r) => r.symbol)).toEqual(['SQQQ', 'QQQ261231C00666000']);
    expect(h.rows[0]).toMatchObject({
      value: '12070.00',
      pctOfEquity: '12.07',
      differs: false,
      // N515: 284 × (42.50 − 42.70) = −56.80, −0.47% of $12,126.80 paid.
      unrealized: '-56.80',
      unrealizedPct: '-0.47',
    });
    expect(h.rows[1]).toMatchObject({
      assetClass: 'option',
      words: 'QQQ 666 call, expiring Thu Dec 31',
      price: '20.1',
      value: '2010.00',
      // 100 × (20.10 − 19.27) = +83.00, +4.31% of $1,927 paid.
      unrealized: '83.00',
      unrealizedPct: '4.31',
    });
    expect(h).toMatchObject({
      cash: '85920.00',
      cashPct: '85.92',
      long: '14080.00',
      longPct: '14.08',
      short: '0.00',
      differences: 0,
    });
  });

  it("flags a holding the app's fills and the broker disagree on, both ways", () => {
    const h = buildHoldings({
      broker: {
        at,
        positions: [
          {
            instrumentId: 'sqqq',
            symbol: 'SQQQ',
            quantity: '95',
            averageCost: '42.52',
            price: '42.50',
            marketValue: '4037.50',
          },
          {
            instrumentId: 'alpaca:TSLA',
            symbol: 'TSLA',
            quantity: '2',
            averageCost: '400',
            price: '410',
            marketValue: '820',
          },
        ],
      },
      app: new Map([
        ['sqqq', new Decimal(190)],
        ['coin', new Decimal(44)],
      ]),
      instruments: refs,
      marks: new Map([['coin', mark('111.50')]]),
      cash: new Decimal('90000'),
      equity: new Decimal('95000'),
    });
    expect(h.differences).toBe(3);
    const by = Object.fromEntries(h.rows.map((r) => [r.symbol, r]));
    expect(by.SQQQ).toMatchObject({ brokerQuantity: '95', appQuantity: '190', differs: true });
    expect(by.TSLA).toMatchObject({ instrumentId: null, appQuantity: '0', differs: true });
    expect(by.COIN).toMatchObject({
      quantity: '0',
      appQuantity: '44',
      value: '0.00',
      differs: true,
    });
  });

  it("uses the app's holdings at the valuation's marks before the broker reports", () => {
    const h = buildHoldings({
      broker: null,
      app: new Map([
        ['coin', new Decimal(44)],
        ['qqqc', new Decimal(-1)],
      ]),
      instruments: refs,
      marks: new Map([['qqqc', mark('20')]]),
      cash: undefined,
      equity: undefined,
    });
    expect(h.source).toBe('app');
    expect(h.rows[0]).toMatchObject({ symbol: 'QQQ261231C00666000', value: '-2000.00' });
    expect(h.rows[1]).toMatchObject({ symbol: 'COIN', price: null, value: null });
    expect(h).toMatchObject({ short: '-2000.00', long: '0.00', unpriced: 1, cashPct: null });
  });
});

describe('gain or loss on what was paid (N515)', () => {
  it('a short gains when the price falls', () => {
    expect(unrealizedOf(new Decimal(-900), new Decimal(-1000))).toEqual({
      unrealized: '100.00',
      unrealizedPct: '10.00',
    });
  });
  it('is empty without a value', () => {
    expect(unrealizedOf(undefined, new Decimal(5))).toEqual({
      unrealized: null,
      unrealizedPct: null,
    });
  });
});
