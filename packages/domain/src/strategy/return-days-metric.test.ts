import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  checkMetricRef,
  computeMetric,
  describeReturnDays,
  formatMetric,
  metricRequirements,
  returnDaysWindow,
  type MetricReader,
} from './metrics';
import type { IndicatorExpr, MarketExpr } from './schema';
import { describeExpr } from './text';

/**
 * Return (days), N732: close(M days ago) / close(N + M days ago) − 1, the skip
 * on top of the window. Hand-computed from fixed closes; the months form is
 * checked unchanged alongside it.
 */

// Oldest first; the last is "today".
const CLOSES = [
  '400.00',
  '402.00',
  '401.50',
  '399.00',
  '404.00',
  '405.20',
  '403.10',
  '398.50',
  '400.40',
  '396.00',
];

function reader(closes: readonly string[], last = closes.length - 1): MetricReader {
  return {
    value(expr: MarketExpr | IndicatorExpr, barsBack: number) {
      const at = last - expr.offset - barsBack;
      if (at < 0 || expr.kind !== 'market') return undefined;
      const c = closes[at];
      return c === undefined ? undefined : new Decimal(c);
    },
  };
}

const SPY = 'spy-id';
const days = (lookbackDays: number, skipDays: number) => ({
  metric: 'return_days',
  params: { lookbackDays, skipDays },
});

describe('Return (days), N732', () => {
  it('1 day ending today is today over yesterday', () => {
    const v = computeMetric(days(1, 0), SPY, reader(CLOSES), 0);
    expect(v?.toString()).toBe(new Decimal('396.00').div('400.40').minus(1).toString());
    expect(formatMetric(days(1, 0), v)).toBe('-1.10%');
  });

  it('5 days ending 1 day ago is close[t−1] / close[t−6] − 1', () => {
    const v = computeMetric(days(5, 1), SPY, reader(CLOSES), 0);
    // t−1 = 400.40, t−6 = 399.00
    expect(v?.toString()).toBe(new Decimal('400.40').div('399.00').minus(1).toString());
  });

  it('reads as of an earlier bar with barsBack', () => {
    const v = computeMetric(days(1, 0), SPY, reader(CLOSES), 2);
    expect(v?.toString()).toBe(new Decimal('398.50').div('403.10').minus(1).toString());
  });

  it('is no data, never zero, without enough history', () => {
    // 10 closes: 9 + 0 needs t−9 (there), 9 + 1 needs t−10 (missing).
    expect(computeMetric(days(9, 0), SPY, reader(CLOSES), 0)).toBeDefined();
    expect(computeMetric(days(9, 1), SPY, reader(CLOSES), 0)).toBeUndefined();
    expect(computeMetric(days(1, 0), SPY, reader(['400.00']), 0)).toBeUndefined();
    expect(computeMetric(days(1, 0), SPY, reader([]), 0)).toBeUndefined();
  });

  it('is no data on a zero start price', () => {
    expect(computeMetric(days(1, 0), SPY, reader(['0', '400.00']), 0)).toBeUndefined();
  });

  it('loads window + skip bars of history', () => {
    expect(returnDaysWindow({ lookbackDays: 5, skipDays: 1 })).toEqual({ from: 6, to: 1 });
    const [series] = metricRequirements(days(5, 1), SPY);
    expect(series).toMatchObject({
      kind: 'market',
      instrumentId: SPY,
      field: 'close',
      interval: '1d',
      adjustment: 'split_and_dividend',
      offset: 6,
    });
  });

  it('defaults to 1 day ending today', () => {
    const v = computeMetric({ metric: 'return_days', params: {} }, SPY, reader(CLOSES), 0);
    expect(v?.toString()).toBe(new Decimal('396.00').div('400.40').minus(1).toString());
  });

  it('validates whole trading days in range', () => {
    expect(checkMetricRef(days(1, 0))).toEqual([]);
    expect(checkMetricRef(days(60, 20))).toEqual([]);
    expect(checkMetricRef(days(0, 0))).toEqual(['Window (trading days) must be at least 1']);
    expect(checkMetricRef(days(61, 0))).toEqual(['Window (trading days) must be at most 60']);
    expect(checkMetricRef(days(5, 21))).toEqual(['Ending (trading days ago) must be at most 20']);
    expect(checkMetricRef(days(1.5, 0))).toEqual(['Window (trading days) must be a whole number']);
    expect(checkMetricRef({ metric: 'return_days', params: { lookbackMonths: '1' } })).toEqual([
      'Return (days) has no parameter "lookbackMonths"',
    ]);
  });

  it('spells out the span', () => {
    expect(describeReturnDays({ lookbackDays: 5, skipDays: 1 })).toBe(
      'Return over 5 days ending 1 day ago',
    );
    expect(describeReturnDays({ lookbackDays: 1, skipDays: 0 })).toBe(
      'Return over 1 day ending today',
    );
    expect(describeReturnDays({ lookbackDays: 10, skipDays: 2 })).toBe(
      'Return over 10 days ending 2 days ago',
    );
    const text = describeExpr(
      {
        kind: 'metric',
        id: 'm',
        metric: 'return_days',
        params: { lookbackDays: 1, skipDays: 0 },
        instrumentId: SPY,
      },
      (id) => (id === SPY ? 'SPY' : undefined),
    );
    expect(text).toBe('Return over 1 day ending today of SPY');
  });
});

describe('Return (months) unchanged by N732', () => {
  // 260 closes rising 1 a day from 100: today 359.
  const LONG = Array.from({ length: 260 }, (_, i) => String(100 + i));

  it('12-1 is close[t−21] / close[t−252] − 1 (skip inside the window)', () => {
    const v = computeMetric(
      { metric: 'return', params: { lookbackMonths: '12', skipMonths: '1' } },
      SPY,
      reader(LONG),
      0,
    );
    expect(v?.toString()).toBe(
      new Decimal(359 - 21)
        .div(359 - 252)
        .minus(1)
        .toString(),
    );
  });

  it('1-0 is close[t] / close[t−21] − 1 and still reads Return(1, 0)', () => {
    const v = computeMetric(
      { metric: 'return', params: { lookbackMonths: '1', skipMonths: '0' } },
      SPY,
      reader(LONG),
      0,
    );
    expect(v?.toString()).toBe(
      new Decimal(359)
        .div(359 - 21)
        .minus(1)
        .toString(),
    );
    const text = describeExpr(
      {
        kind: 'metric',
        id: 'm',
        metric: 'return',
        params: { skipMonths: '0', lookbackMonths: '1' },
        instrumentId: SPY,
      },
      () => 'SPY',
    );
    expect(text).toBe('Return(1, 0) of SPY');
  });
});
