import { describe, expect, it } from 'vitest';
import { datasetBytes } from './report';

describe("the store's size on disk per dataset (N911)", () => {
  it('adds up each dataset’s tables and the minute bars’ monthly partitions', () => {
    const sizes = datasetBytes([
      { name: 'bar_1d_raw', bytes: 100 },
      { name: 'bar_1d_adj', bytes: 50 },
      { name: 'bar_1d_adj_prior', bytes: 5 },
      { name: 'bar_1m_raw_2016_01', bytes: 1000 },
      { name: 'bar_1m_raw_2016_02', bytes: 1000 },
      { name: 'bar_5m_raw_2016_01', bytes: 200 },
      { name: 'factor', bytes: 7 },
      { name: 'factor_set', bytes: 3 },
      { name: 'coverage', bytes: 999 },
    ]);
    expect(sizes.daily_bars).toBe(155);
    expect(sizes.minute_bars).toBe(2200);
    expect(sizes.adjustment_factors).toBe(10);
    expect(sizes.option_daily_bars).toBe(0);
  });
});
