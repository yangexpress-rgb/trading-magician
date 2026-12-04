import type { PerformanceTradeDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import {
  assetText,
  daysHeldText,
  entryText,
  exitText,
  reasonText,
  totalCost,
  totalProceeds,
} from './cycle-records';

const leg = (over: Partial<PerformanceTradeDto['legs'][number]> = {}) => ({
  legLabel: 'Buy',
  accountId: 'a',
  accountName: 'Paper',
  instrumentId: 'i',
  symbol: 'COIN',
  side: 'long' as const,
  opened: '44',
  closed: '44',
  averageOpen: '111.8827',
  averageClose: '97.14',
  cost: '4922.84',
  proceeds: '4274.16',
  gross: '-648.68',
  fees: '0.10',
  net: '-648.78',
  ...over,
});

describe('cycle record words (brief v0.2 §3.1)', () => {
  it('words a stock round trip (F2)', () => {
    const l = leg();
    expect(entryText(l)).toBe('Buy 44 COIN at $111.88');
    expect(exitText(l)).toBe('Sell 44 at $97.14');
    expect(totalCost({ legs: [l] })).toBeCloseTo(4922.84);
    expect(totalProceeds({ legs: [l] })).toBeCloseTo(4274.16);
  });

  it('words a sold option bought back, and an open leg (F1, F4)', () => {
    const sold = leg({ side: 'short', symbol: 'SPY260131P00741000', opened: '1', closed: '1' });
    expect(entryText(sold)).toMatch(/^Sell 1 SPY/);
    expect(exitText(sold)).toMatch(/^Buy back 1 at/);
    const open = leg({ closed: '0', averageClose: null, proceeds: null, net: null });
    expect(exitText(open)).toBeNull();
    expect(totalProceeds({ legs: [open] })).toBeNull();
  });

  it('names each asset once, counts trading days and gives open cycles no ending', () => {
    expect(assetText({ legs: [leg(), leg({ legLabel: 'Add' }), leg({ symbol: 'SPY' })] })).toBe(
      'COIN / SPY',
    );
    expect(daysHeldText(1)).toBe('1 trading day');
    expect(daysHeldText(12)).toBe('12 trading days');
    expect(reasonText({ closedAt: null, ending: null })).toBe('—');
    expect(reasonText({ closedAt: '2026-12-03T14:31:07Z', ending: null })).toBe('Not recorded');
    expect(
      reasonText({
        closedAt: '2026-12-03T14:31:07Z',
        ending: { code: 'manual', label: 'Closed by you', detail: null },
      }),
    ).toBe('Closed by you');
  });
});
