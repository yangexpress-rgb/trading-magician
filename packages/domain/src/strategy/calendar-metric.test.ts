import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { regularSession } from '../market/calendar';
import { computeMetric, tradingDayOfMonth, type MetricReader } from './metrics';

describe('trading day of the month (N981)', () => {
  it('counts NYSE trading days from the start and from the end', () => {
    // December 2016: the 1st is a Thursday, the 26th a holiday, the 30th the last trading day.
    expect(tradingDayOfMonth('2016-12-01', 'start')).toBe(1);
    expect(tradingDayOfMonth('2016-12-30', 'end')).toBe(1);
    expect(tradingDayOfMonth('2016-12-29', 'end')).toBe(2);
    expect(tradingDayOfMonth('2016-12-27', 'start')).toBe(18);
    expect(tradingDayOfMonth('2016-12-26', 'start')).toBeUndefined();
    // July 2019: the 4th is a holiday.
    expect(tradingDayOfMonth('2019-07-05', 'start')).toBe(4);
    expect(tradingDayOfMonth('2019-07-31', 'end')).toBe(1);
  });
  it('reads the day of the bar it is evaluated on', () => {
    const end = Date.parse(regularSession('2016-12-29')!.close);
    const r: MetricReader = {
      value: () => new Decimal(1),
      barEnd: (_e, barsBack) => (barsBack === 0 ? end : undefined),
    };
    const ref = { metric: 'trading_day_of_month', params: { from: 'end' } };
    expect(computeMetric(ref, 'x', r)?.toNumber()).toBe(2);
    expect(computeMetric({ ...ref, params: {} }, 'x', r)?.toNumber()).toBe(20);
    expect(computeMetric(ref, 'x', r, 1)).toBeUndefined();
  });
});

describe('earnings reaction (N981)', () => {
  // Closes on four days: 2019-07-29 Mon .. 2019-08-01 Thu, the latest first.
  const days = ['2019-08-01', '2019-07-31', '2019-07-30', '2019-07-29'];
  const closes = [110, 100, 104, 100];
  const reader = (releases: Record<string, 'before_open' | 'during_session' | 'after_close'>) =>
    ({
      value: (_e, barsBack) =>
        closes[barsBack] === undefined ? undefined : new Decimal(closes[barsBack]!),
      barEnd: (_e, barsBack) =>
        days[barsBack] ? Date.parse(regularSession(days[barsBack]!)!.close) : undefined,
      earningsOn: (_id, day) => releases[day],
    }) satisfies MetricReader;
  const ref = { metric: 'earnings_reaction', params: {} };
  it('reads the release day for a release before the open or during the session', () => {
    const r = reader({ '2019-07-30': 'before_open' });
    expect(computeMetric(ref, 'x', r, 2)?.toNumber()).toBeCloseTo(0.04);
    expect(computeMetric(ref, 'x', r, 1)?.toNumber()).toBe(0);
    expect(computeMetric(ref, 'x', r, 0)?.toNumber()).toBe(0);
  });
  it('reads the next day for a release after the close', () => {
    const r = reader({ '2019-07-31': 'after_close' });
    expect(computeMetric(ref, 'x', r, 1)?.toNumber()).toBe(0);
    expect(computeMetric(ref, 'x', r, 0)?.toNumber()).toBeCloseTo(0.1);
  });
  it('is 0 without a release, and unknown without the releases', () => {
    expect(computeMetric(ref, 'x', reader({}), 0)?.toNumber()).toBe(0);
    const plain: MetricReader = { ...reader({}) };
    delete plain.earningsOn;
    expect(computeMetric(ref, 'x', plain, 0)).toBeUndefined();
  });
});
