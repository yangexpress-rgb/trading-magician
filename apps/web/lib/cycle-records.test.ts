import type { PerformanceTradeDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import {
  assetText,
  daysHeldText,
  entryPrice,
  entryQuantityText,
  entryText,
  exitPrice,
  exitQuantityText,
  exitText,
  optionReturnLines,
  reasonText,
  signedPriceText,
  singleInstrument,
  structureText,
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

describe('entry and exit prices as cash flow (Yong, 2026-12-04)', () => {
  it('signs a stock round trip: buy negative, sell positive (S00038 cycle 1)', () => {
    const t = { legs: [leg()] };
    expect(signedPriceText(entryPrice(t))).toBe('−111.88');
    expect(signedPriceText(exitPrice(t))).toBe('+97.14');
    expect(singleInstrument(t)).toBe(true);
    expect(entryText(leg(), false)).toBe('Buy 44 COIN');
    expect(exitText(leg(), false)).toBe('Sell 44');
  });

  it('signs a sold put bought back: sell positive, buy back negative (S00075 cycle 1)', () => {
    const t = {
      legs: [
        leg({
          side: 'short',
          symbol: 'SPY260131P00741000',
          opened: '1',
          closed: '1',
          averageOpen: '15.33',
          averageClose: '14.35',
        }),
      ],
    };
    expect(signedPriceText(entryPrice(t))).toBe('+15.33');
    expect(signedPriceText(exitPrice(t))).toBe('−14.35');
  });

  it('averages one instrument across legs and shows nothing for an open exit', () => {
    const t = {
      legs: [
        leg({ opened: '10', averageOpen: '100', closed: '0', averageClose: null }),
        leg({ legLabel: 'Add', opened: '30', averageOpen: '104', closed: '0', averageClose: null }),
      ],
    };
    expect(entryPrice(t)).toBeCloseTo(-103);
    expect(exitPrice(t)).toBeNull();
    expect(signedPriceText(null)).toBe('—');
  });

  it('nets a multi-leg set per set: credit positive, debit negative', () => {
    // 2 sets of a put credit spread: sell 2 at 3.10, buy 2 at 1.20 → +1.90 a set in;
    // closed by buying the short back at 0.50 and selling the long at 0.10 → −0.40 a set.
    const t = {
      legs: [
        leg({
          instrumentId: 's',
          side: 'short',
          opened: '2',
          closed: '2',
          averageOpen: '3.10',
          averageClose: '0.50',
        }),
        leg({
          instrumentId: 'l',
          side: 'long',
          opened: '2',
          closed: '2',
          averageOpen: '1.20',
          averageClose: '0.10',
        }),
      ],
    };
    expect(singleInstrument(t)).toBe(false);
    expect(entryPrice(t)).toBeCloseTo(1.9);
    expect(exitPrice(t)).toBeCloseTo(-0.4);
    // A debit set: buy the near leg dearer than the far leg sold.
    const debit = {
      legs: [
        leg({
          instrumentId: 'a',
          side: 'long',
          opened: '1',
          closed: '0',
          averageOpen: '5',
          averageClose: null,
        }),
        leg({
          instrumentId: 'b',
          side: 'short',
          opened: '1',
          closed: '0',
          averageOpen: '2',
          averageClose: null,
        }),
      ],
    };
    expect(signedPriceText(entryPrice(debit))).toBe('−3.00');
  });
});

describe('options record return bases (brief v0.2 §4.2)', () => {
  const story = {
    underlying: 'SPY',
    structure: 'Cash-secured put',
    dteAtEntry: 30,
    kind: 'credit' as const,
    entryNet: '1533.00',
    exitNet: '-1435.00',
    maxLoss: '72570.00',
    maxLossBasis: 'order_time' as const,
    cashSetAside: '74100.00',
    underlyingAtEntry: null,
    underlyingAtExit: null,
    underlyingMovePct: null,
    ivPercentileAtEntry: null,
  };

  it('reads F1 as credit kept, share of max loss and of cash set aside', () => {
    expect(optionReturnLines({ option: story, net: '97.92', returnPct: '6.39' })).toEqual({
      basis: 'of the credit kept',
      extra: ['+0.13% of max loss ($72,570.00)', '+0.13% of cash set aside ($74,100.00)'],
    });
    expect(structureText(story)).toBe('Cash-secured put · 30 DTE');
  });

  it('reads a debit trade on the debit paid, and nothing for stock or open cycles', () => {
    const debit = { ...story, kind: 'debit' as const, maxLoss: '210.00', cashSetAside: null };
    expect(optionReturnLines({ option: debit, net: '-50', returnPct: '-23.81' })).toEqual({
      basis: 'of debit paid',
      extra: [],
    });
    expect(optionReturnLines({ option: null, net: '5', returnPct: '1' })).toBeNull();
    expect(optionReturnLines({ option: story, net: null, returnPct: null })).toBeNull();
  });
});

describe('Entry and Exit as quantities (Yong, 2026-12-04)', () => {
  it('gives one instrument its quantity and a multi-leg set its sets', () => {
    expect(entryQuantityText({ legs: [leg()] })).toBe('44');
    expect(exitQuantityText({ legs: [leg()] })).toBe('44');
    expect(exitQuantityText({ legs: [leg({ closed: '0', averageClose: null })] })).toBeNull();
    const set = {
      legs: [
        leg({ instrumentId: 's', side: 'short', opened: '2', closed: '2' }),
        leg({ instrumentId: 'l', side: 'long', opened: '2', closed: '0' }),
      ],
    };
    expect(entryQuantityText(set)).toBe('2 sets');
    expect(exitQuantityText(set)).toBe('2 sets');
  });
});
