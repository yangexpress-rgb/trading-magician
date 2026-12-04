import type { PerformanceSummaryDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import { byChangeDesc, parseContributionView } from './contribution-view';

type Row = PerformanceSummaryDto['byStrategy'][number];
const row = (id: string, changePct: string | null, hasRun = true): Row => ({
  strategyId: id,
  strategyName: id,
  strategyNumber: null,
  accountId: 'a',
  accountName: 'Alpaca paper ••••4BD4',
  accountMode: 'paper',
  net: '0',
  closedTrades: 0,
  machine: false,
  peakCapital: '0',
  returnOnPeakCapitalPct: null,
  todayPnl: '0',
  todayPct: null,
  category: 'stock_etf' as Row['category'],
  run: hasRun
    ? { initialEquity: '100', holdingsValue: '0', cash: '100', equity: '100', changePct }
    : null,
});

describe('Contribution by strategy view (N548)', () => {
  it('opens as cards on a phone and as the table elsewhere until one is chosen', () => {
    expect(parseContributionView(null, true)).toBe('cards');
    expect(parseContributionView(null, false)).toBe('table');
    expect(parseContributionView('junk', true)).toBe('cards');
    expect(parseContributionView('table', true)).toBe('table');
    expect(parseContributionView('cards', false)).toBe('cards');
  });

  it('sorts cards by Change, highest first, rows without a run last', () => {
    const rows = [
      row('low', '0.1'),
      row('none', null, false),
      row('high', '1.81'),
      row('neg', '-2'),
    ];
    expect(rows.sort(byChangeDesc).map((r) => r.strategyId)).toEqual([
      'high',
      'low',
      'neg',
      'none',
    ]);
  });
});
