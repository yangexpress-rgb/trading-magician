import { describe, expect, it } from 'vitest';
import { rowChartHref } from './index-ticker';

describe('sidebar banner rows (N799)', () => {
  it('opens SPY and QQQ in Price charts', () => {
    expect(rowChartHref('SPY')).toBe('/research?symbol=SPY');
    expect(rowChartHref('QQQ')).toBe('/research?symbol=QQQ');
  });
  it('leaves the index, VIX and F&G rows on Sentiment', () => {
    for (const s of ['SPX', 'NDX', 'VIX', 'F&G']) expect(rowChartHref(s)).toBeNull();
  });
});
