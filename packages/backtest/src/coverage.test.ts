import { type Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { dataCoverage, planSeries, seriesKey } from './data';
import { A, B, INSTRUMENTS, close, compare, inputs, leg, strategy } from './test-utils';

/** N459: a run whose dates have no bars fails with a reason instead of "completing" at 0%. */
const def = strategy(
  compare(close(A), 'gt', close(B)),
  [leg('buy')],
  compare(close(A), 'lt', close(B)),
  [leg('sell', { side: 'close' })],
);
const plans = planSeries(def, inputs('2018-12-28', '2019-12-28'));
const sym = (id: string) => INSTRUMENTS.get(id)!.symbol;
const bar = (day: string): Bar => {
  const p = new Decimal(100);
  return {
    start: `${day}T14:30:00.000Z`,
    end: `${day}T21:00:00.000Z`,
    open: p,
    high: p,
    low: p,
    close: p,
    volume: new Decimal(1000),
  };
};
const loaded = (days: Record<string, string[]>) => ({
  series: new Map(
    plans.map((p) => [seriesKey(p.spec), (days[p.spec.instrumentId] ?? []).map(bar)] as const),
  ),
});

describe('dataCoverage', () => {
  it('fails a run whose dates are all before the feed starts, naming the first day', () => {
    const c = dataCoverage(
      loaded({ [A]: ['2020-07-27', '2020-07-28'], [B]: ['2020-07-27'] }),
      plans,
      INSTRUMENTS,
      '2018-12-28',
      '2019-12-28',
    );
    expect(c.problem).toBe(
      `No price data covers Dec 28, 2018 to Dec 28, 2019. The data feed has bars for ${sym(A)} from Jul 27, 2020, ${sym(B)} from Jul 27, 2020; pick dates after Jul 27, 2020.`,
    );
  });

  it('fails a run when the feed returned nothing at all', () => {
    const c = dataCoverage(loaded({}), plans, INSTRUMENTS, '2018-12-28', '2019-12-28');
    expect(c.problem).toMatch(/returned no bars for these dates/);
  });

  it('runs when bars cover part of the dates, and says where a series starts late', () => {
    const c = dataCoverage(
      loaded({ [A]: ['2018-12-28', '2019-06-03'], [B]: ['2019-06-03'] }),
      plans,
      INSTRUMENTS,
      '2018-12-28',
      '2019-12-28',
    );
    expect(c.problem).toBeUndefined();
    expect(c.warnings).toEqual([
      `${sym(B)}: the data feed's bars start on Jun 3, 2019, after the start date, so the test covers ${sym(B)} only from then`,
    ]);
  });

  it('allows a few days of weekend and holiday slack at the start', () => {
    const c = dataCoverage(
      loaded({ [A]: ['2019-01-02'], [B]: ['2019-01-02'] }),
      plans,
      INSTRUMENTS,
      '2018-12-28',
      '2019-12-28',
    );
    expect(c).toEqual({ warnings: [] });
  });
});
