import type { BacktestOrder, PhaseConditionReport } from '@tm/backtest';
import type { Comparison } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import {
  describeOrder,
  describeValues,
  explainFillSizing,
  explainOrder,
  summarizeConditions,
} from './backtest-explain';

const order = (patch: Partial<BacktestOrder>): BacktestOrder => ({
  cycle: 1,
  phase: 'entry',
  legId: 'l1',
  legLabel: 'Buy NKE',
  instrumentId: 'i1',
  symbol: 'NKE',
  side: 'buy',
  orderType: 'market',
  timeInForce: 'day',
  outcome: 'filled',
  reason: null,
  detail: {},
  decidedAt: '2026-10-01T20:00:00.000Z',
  activeFrom: '2026-10-02T13:30:00.000Z',
  endedAt: null,
  quantity: '10',
  limitPrice: null,
  stopPrice: null,
  referencePrice: '70',
  filledQuantity: '0',
  averagePrice: null,
  fills: 0,
  barsWorking: 0,
  bestPrice: null,
  ...patch,
});

const cmp = (operator: Comparison['operator']): Comparison => ({
  kind: 'comparison',
  id: 'c',
  operator,
  left: { kind: 'constant', id: 'l', value: '1' },
  right: { kind: 'constant', id: 'r', value: '2' },
});

describe('explainOrder', () => {
  it('explains a price-collar cancel with its figures', () => {
    expect(
      explainOrder(
        order({
          outcome: 'canceled',
          reason: 'collar_cancel',
          detail: { reference: '70', price: '74.2', movePct: '6', limitPct: '5' },
        }),
      ),
    ).toBe(
      'The next open was $74.20, 6.00% from the last close of $70.00. The price collar allows 5.00%.',
    );
  });

  it('names both prices, when each was taken and the anchor (N325)', () => {
    const base = { reference: '70', price: '74.2', movePct: '6', limitPct: '5' };
    expect(
      explainOrder(
        order({
          outcome: 'canceled',
          reason: 'collar_cancel',
          detail: {
            ...base,
            referenceSource: 'decision',
            referenceAt: '2025-03-03T14:40:00.000Z',
            priceAt: '2025-03-03T14:40:00.000Z',
          },
        }),
      ),
    ).toBe(
      'The price was $74.20 at Mar 3, 2025, 9:40 AM ET, 6.00% from $70.00 at Mar 3, 2025, 9:40 AM ET (the last close when it was decided, the same session). The price collar allows 5.00%.',
    );
    expect(
      explainOrder(
        order({
          outcome: 'canceled',
          reason: 'collar_cancel',
          detail: {
            ...base,
            referenceSource: 'release_snapshot',
            referenceAt: '2025-03-03T14:30:00.000Z',
            priceAt: '2025-03-03T14:35:00.000Z',
          },
        }),
      ),
    ).toBe(
      "The price was $74.20 at Mar 3, 2025, 9:35 AM ET, 6.00% from $70.00 at Mar 3, 2025, 9:30 AM ET (release snapshot: the session's first price). The price collar allows 5.00%.",
    );
  });

  it('explains an order placed at the last close of the test', () => {
    expect(
      explainOrder(order({ phase: 'exit', outcome: 'working_at_end', reason: 'no_bar_after' })),
    ).toMatch(/^It was placed at the last close, so the test ended before a bar it could fill on/);
  });

  it('leads with what filled', () => {
    expect(
      explainOrder(
        order({
          outcome: 'partial',
          reason: 'day_expired',
          filledQuantity: '4',
          averagePrice: '70.1',
          fills: 2,
        }),
      ),
    ).toBe('Filled 4 of 10 at $70.10 average. It was a day order and expired at the close.');
  });

  it('shows the best price a resting limit saw', () => {
    expect(
      explainOrder(
        order({
          orderType: 'limit',
          limitPrice: '65',
          outcome: 'working_at_end',
          reason: 'limit_not_reached',
          bestPrice: '66.5',
          barsWorking: 3,
        }),
      ),
    ).toBe('The price never reached the $65.00 limit: the best was $66.50 over 3 bars.');
  });
});

describe('explainOrder fills', () => {
  it('names one full fill and its price', () => {
    expect(explainOrder(order({ filledQuantity: '10', averagePrice: '70.25', fills: 1 }))).toBe(
      'Filled 10 at $70.25.',
    );
  });
});

describe('describeOrder', () => {
  it('writes side, size, type and time in force', () => {
    expect(describeOrder(order({ orderType: 'limit', limitPrice: '65' }))).toBe(
      'Buy 10 NKE · Limit at $65.00 · Day',
    );
  });
});

describe('describeValues', () => {
  it('shows both sides, and the previous bar for crosses', () => {
    expect(describeValues(cmp('gt'), { id: 'c', truth: true, left: '101.5', right: '100' })).toBe(
      '101.50 vs 100',
    );
    expect(
      describeValues(cmp('crosses_above'), {
        id: 'c',
        truth: true,
        left: '101',
        right: '100',
        prevLeft: '99',
        prevRight: '100',
      }),
    ).toBe('101 (was 99) vs 100 (was 100)');
    expect(describeValues(cmp('gt'), { id: 'c', truth: null, left: null, right: '100' })).toBe(
      'no data vs 100',
    );
  });
});

describe('summarizeConditions', () => {
  const report = (patch: Partial<PhaseConditionReport>) =>
    ({
      evaluated: 3,
      trueBars: 1,
      falseBars: 2,
      unknownBars: 0,
      fired: 1,
      ...patch,
    }) as PhaseConditionReport;

  it('counts the bars and firings', () => {
    expect(summarizeConditions('entry', report({}))).toBe(
      'Entry conditions were checked on 3 bars: true on 1, false on 2. They fired once.',
    );
  });

  it('counts a group Entry per stock-day and names what fired counts (N728)', () => {
    expect(
      summarizeConditions(
        'entry',
        report({
          evaluated: 25000,
          trueBars: 400,
          falseBars: 24500,
          unknownBars: 100,
          fired: 341,
          perMember: { days: 250, firedDays: 120 },
        }),
      ),
    ).toBe(
      'Entry conditions were checked for each selected stock on 250 days, 25000 stock-days in all: true on 400, false on 24500, no data on 100. It fired 341 times, once for each stock entered, on 120 days.',
    );
  });

  it('says why Exit was never checked', () => {
    expect(summarizeConditions('exit', report({ evaluated: 0 }))).toBe(
      'The Exit conditions were never checked, because no Entry filled to open a position.',
    );
  });
});

describe('own standings in the Why line (N440)', () => {
  it('states the value and its percentile among the earlier values', () => {
    const check = {
      id: 'c',
      truth: true as const,
      left: '0.0451',
      standing: { percentile: 0.931, window: 252 },
    };
    expect(describeValues(cmp('own_high'), check)).toBe(
      '0.05 (percentile 93.10 among 252 earlier values)',
    );
  });
  it('says when there are too few earlier values', () => {
    const check = { id: 'c', truth: null, left: '0.04', standing: { percentile: null, window: 0 } };
    expect(describeValues(cmp('own_low'), check)).toBe('0.04 (too few earlier values to rank)');
  });
});

describe('quintiles in the Why line (N441)', () => {
  const quintile = { fraction: 0.85, known: 503, topFrom: 0.41, bottomBelow: 0.12 };
  it('states the value against the day’s top edge and the members ranked', () => {
    const check = { id: 'c', truth: true as const, left: '0.45', quintile };
    expect(describeValues(cmp('top_quintile'), check)).toBe(
      '0.45 (top quintile from 0.41, 503 members with a value)',
    );
  });
  it('uses the bottom edge for the bottom quintile', () => {
    const check = { id: 'c', truth: false as const, left: '0.45', quintile };
    expect(describeValues(cmp('bottom_quintile'), check)).toBe(
      '0.45 (bottom quintile below 0.12, 503 members with a value)',
    );
  });
  it('says when ties left the quintile empty', () => {
    const check = {
      id: 'c',
      truth: false as const,
      left: '1',
      quintile: { ...quintile, topFrom: null },
    };
    expect(describeValues(cmp('top_quintile'), check)).toBe(
      '1 (the top quintile was empty: tied values, 503 members with a value)',
    );
  });
  it('says when the day was not ranked', () => {
    const check = { id: 'c', truth: null, left: '0.45' };
    expect(describeValues(cmp('top_quintile'), check)).toBe('0.45 (not ranked that day)');
  });
});

describe('explainFillSizing (N458)', () => {
  it('says how a dollar-amount leg was sized at the fill', () => {
    expect(
      explainFillSizing({
        amount: '25000',
        decisionPrice: '690.68',
        decisionQuantity: '36',
        fillPrice: '724.6571',
        quantity: '34',
      }),
    ).toBe(
      "Sized at the fill: $25,000.00 ÷ $724.66 fill price = 34 shares (36 shares at the signal's $690.68 close).",
    );
  });

  it('says when a limit cut an order at the fill', () => {
    expect(
      explainFillSizing({
        decisionPrice: '690.68',
        decisionQuantity: '36',
        fillPrice: '724.6571',
        quantity: '34',
        cappedBy: 'max_order_size',
        capLimit: '25000',
      }),
    ).toBe(
      'Cut to 34 shares from 36 at the $724.66 fill price to stay within Maximum order size of $25,000.00.',
    );
  });
});
