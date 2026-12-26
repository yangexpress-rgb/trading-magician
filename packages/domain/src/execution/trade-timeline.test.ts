import { describe, expect, it } from 'vitest';
import {
  brokerOrderStatus,
  cycleTimelines,
  openingOrderBySymbol,
  sentOrders,
} from './trade-timeline';
import type { TradeRecords } from './trade-timeline';
import { S00085_CYCLE, S00085_DEC7, S00085_REFUSAL } from './trade-timeline-fixtures';

describe('cycle timeline (brief §5, S00085-ED Dec 7)', () => {
  const [timeline] = cycleTimelines(S00085_DEC7, new Map([[S00085_CYCLE, 'Put credit spread']]));

  it('reads deferral, refusal, then the one order, in order', () => {
    expect(timeline?.events.map((e) => [e.kind, e.at])).toEqual([
      ['deferred', '2026-12-07T15:00:11.887Z'],
      ['refused', '2026-12-07T15:01:14.914Z'],
      ['order', '2026-12-07T15:30:07.854Z'],
    ]);
  });

  it('gives the refusal its reason and numbers', () => {
    const refused = timeline?.events[1];
    expect(refused).toMatchObject({
      kind: 'refused',
      text: S00085_REFUSAL,
      quote: 'Quote $0.48 bid / $3.60 ask, 2s old.',
    });
  });

  it('names the retry, the mid price and floor, the steps and the fill', () => {
    const e = timeline?.events[2];
    if (e?.kind !== 'order') throw new Error('expected the order');
    expect(e.heading).toBe('Retry');
    expect(e.priced).toContain('The picker moved to the 58 strike');
    expect(e.priced).toContain('Set priced at the mids: net credit $1.04; floor $0.60.');
    expect(e.order.placedAt).toBe('2026-12-07T15:30:08.152Z');
    expect(e.order.placedNet).toEqual({ amount: '1.04', kind: 'credit' });
    expect(e.order.steps.map((s) => [s.at, s.net?.amount, s.net?.kind])).toEqual([
      ['2026-12-07T15:31:40.903Z', '0.93', 'credit'],
      ['2026-12-07T15:33:12.815Z', '0.82', 'credit'],
      ['2026-12-07T15:34:46.467Z', '0.71', 'credit'],
    ]);
    expect(e.order).toMatchObject({
      status: 'Filled',
      title: 'Put credit spread',
      endedAt: '2026-12-07T15:34:46.679Z',
      filledNet: { amount: '0.71', kind: 'credit' },
      filledDollars: '71.00',
    });
    expect(e.order.filled).toEqual([
      { verb: 'Sold', quantity: '1', words: 'EEM 58 put, expiring Fri Jan 8', price: '1.99' },
      { verb: 'Bought', quantity: '1', words: 'EEM 55 put, expiring Fri Jan 8', price: '1.28' },
    ]);
  });
});

describe('the broker record (brief §3 Layer 4)', () => {
  it('lists the one combo the broker got, never the deferral or refusal', () => {
    const orders = sentOrders(S00085_DEC7);
    expect(orders).toHaveLength(1);
    expect(orders[0]?.legs.map((l) => l.words)).toEqual([
      'EEM 58 put, expiring Fri Jan 8',
      'EEM 55 put, expiring Fri Jan 8',
    ]);
    expect(orders[0]?.status).toBe('Filled');
  });

  it('uses order words only', () => {
    expect(brokerOrderStatus(['acknowledged', 'acknowledged'])).toBe('Working');
    expect(brokerOrderStatus(['filled', 'acknowledged'])).toBe('Working');
    expect(brokerOrderStatus(['canceled', 'canceled'])).toBe('Canceled');
    expect(brokerOrderStatus(['rejected'])).toBe('Rejected');
  });
});

describe('held legs by the order that opened them (brief §3 Layer 2)', () => {
  it('maps both legs to the one combo', () => {
    const m = openingOrderBySymbol(S00085_DEC7);
    expect(m.get('EEM270108P00058000')).toBe('tm1-cd51df6c');
    expect(m.get('EEM270108P00055000')).toBe('tm1-cd51df6c');
  });
});

describe('an older set re-priced one leg at a time (S00085-ED Dec 4)', () => {
  const legs: TradeRecords['intents'] = S00085_DEC7.intents
    .filter((r) => r.groupId === 'tm1-cd51df6c')
    .map((r) => ({
      ...r,
      id: `${r.id}-dec4`,
      groupId: 'tm1-dec4',
      state: 'canceled',
      filledAt: null,
      averagePrice: null,
      filledQuantity: '0',
      detail: r.detail?.combo
        ? { ...r.detail, combo: { ...r.detail.combo, netLimit: '-0.69' } }
        : r.detail,
    }));
  const sell = legs.find((r) => r.direction === 'sell');
  const records: TradeRecords = {
    intents: legs,
    reprices: [
      {
        intentId: sell?.id ?? '',
        at: '2026-12-04T15:32:28.177Z',
        step: null,
        steps: null,
        netLimit: null,
        limitPrice: '1.86',
      },
    ],
    fills: [],
  };

  it('keeps the net path to stored nets and names the leg re-price', () => {
    const [o] = sentOrders(records);
    expect(o?.placedNet).toEqual({ amount: '0.69', kind: 'credit' });
    expect(o?.steps).toEqual([
      {
        at: '2026-12-04T15:32:28.177Z',
        net: null,
        leg: { words: 'EEM 58 put, expiring Fri Jan 8', limit: '1.86' },
        step: null,
        steps: null,
      },
    ]);
  });
});

describe('a close that failed when sent (N827, S00387-ED Dec 23)', () => {
  it('says the close failed, why and when, instead of "waiting to be sent"', () => {
    const records: TradeRecords = {
      intents: [
        {
          id: 'c83dc30d',
          cycleId: 'cy1',
          runtimeId: 'rt1',
          createdAt: '2026-12-24T04:28:55.133Z',
          submittedAt: null,
          filledAt: null,
          terminalAt: '2026-12-24T04:29:02.388Z',
          phase: 'flatten',
          legLabel: 'Close SPY261231P00686000',
          direction: 'buy',
          quantity: '1',
          limitPrice: null,
          averagePrice: null,
          filledQuantity: '0',
          state: 'failed',
          reason: 'options market orders are only allowed during market hours',
          riskCode: null,
          riskText: null,
          detail: null,
          groupId: null,
          source: 'user',
          closeReason: null,
          symbol: 'SPY261231P00686000',
          multiplier: '100',
        },
      ],
      reprices: [],
      fills: [],
    };
    const [t] = cycleTimelines(records);
    expect(t?.events).toEqual([
      {
        kind: 'settled',
        at: '2026-12-24T04:29:02.388Z',
        text: 'Your close order failed: options market orders are only allowed during market hours. No order is working at the broker and nothing filled.',
      },
    ]);
  });
});
