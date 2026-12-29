import { describe, expect, it } from 'vitest';
import type { StripRow } from '@tm/domain';
import { rowChartHref, tickerAsOf } from './index-ticker';

describe('sidebar banner rows (N799)', () => {
  it('opens SPY and QQQ in Price charts', () => {
    expect(rowChartHref('SPY')).toBe('/research?symbol=SPY');
    expect(rowChartHref('QQQ')).toBe('/research?symbol=QQQ');
  });
  it('leaves the index, VIX and F&G rows on Sentiment', () => {
    for (const s of ['SPX', 'NDX', 'VIX', 'F&G']) expect(rowChartHref(s)).toBeNull();
  });
});

describe('sidebar ETF row times (N937, N942)', () => {
  const prefs = { timeZone: 'America/New_York', locale: 'en-US' };
  const row = (over: Partial<StripRow>): StripRow => ({
    symbol: 'SPY',
    name: 'SPDR S&P 500 ETF Trust',
    state: 'close',
    last: 744,
    change: null,
    changePct: null,
    at: '2026-12-03T14:09:10.000Z',
    date: '2026-12-03',
    dayLow: null,
    dayHigh: null,
    dayRangeNote: null,
    low52: null,
    high52: null,
    basis52: null,
    proxy: null,
    etf: true,
    ...over,
  });
  it('says Pre before the open', () => {
    expect(tickerAsOf(row({ pre: true }), prefs)).toMatch(/^Pre · 9:09:10\sAM ET$/);
  });
  it('says Post after the close', () => {
    expect(tickerAsOf(row({ post: true }), prefs)).toMatch(/^Post · 9:09:10\sAM ET$/);
  });
});
