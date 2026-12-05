import { describe, expect, it } from 'vitest';
import { optionStory, optionStructure, type StoryLeg } from './option-story';

const leg = (over: Partial<StoryLeg> = {}): StoryLeg => ({
  right: 'put',
  strike: '741',
  expiry: '2026-12-31',
  side: 'short',
  opened: '1',
  closed: '1',
  averageOpen: '15.33',
  averageClose: '14.35',
  multiplier: '100',
  ...over,
});

describe('options trade story (cycle-records brief v0.2 §4)', () => {
  it('tells F1: a cash-secured put bought back, max loss at order time', () => {
    const s = optionStory({
      legs: [leg()],
      openedOn: '2026-12-01',
      opens: 1,
      entryDetail: {
        underlying: 'SPY',
        sold: { kind: 'cash_secured_put', maxLoss: '72570.00', buyingPower: '74100.00' },
      },
      exitDetail: null,
    });
    expect(s).toEqual({
      underlying: 'SPY',
      structure: 'Cash-secured put',
      dteAtEntry: 30,
      kind: 'credit',
      entryNet: '1533.00',
      exitNet: '-1435.00',
      maxLoss: '72570.00',
      maxLossBasis: 'order_time',
      cashSetAside: '74100.00',
      underlyingAtEntry: null,
      underlyingAtExit: null,
      underlyingMovePct: null,
      ivPercentileAtEntry: null,
    });
  });

  it('keeps the order-time snapshots and works out the move between them', () => {
    const s = optionStory({
      legs: [leg()],
      openedOn: '2026-12-01',
      opens: 1,
      entryDetail: {
        underlyingPrice: { price: '680.00', at: '2026-12-01T15:00:00Z', source: 'alpaca' },
        ivPercentile: { value: '42.5', asOf: '2026-11-30' },
      },
      exitDetail: {
        underlyingPrice: { price: '693.60', at: '2026-12-01T18:40:00Z', source: 'alpaca' },
      },
    });
    expect(s?.underlyingMovePct).toBe('2.00');
    expect(s?.ivPercentileAtEntry).toEqual({ value: '42.5', asOf: '2026-11-30' });
    // No stored max loss on the order: not recorded, never estimated.
    expect(s?.maxLoss).toBeNull();
    expect(s?.structure).toBe('Sold put');
  });

  it('gives a long option its debit as max loss', () => {
    const s = optionStory({
      legs: [
        leg({ side: 'long', right: 'call', averageOpen: '2.10', closed: '0', averageClose: null }),
      ],
      openedOn: '2026-12-01',
      opens: 1,
      entryDetail: null,
      exitDetail: null,
    });
    expect(s).toMatchObject({
      structure: 'Long call',
      kind: 'debit',
      entryNet: '-210.00',
      exitNet: null,
      maxLoss: '210.00',
      maxLossBasis: 'debit_paid',
    });
  });

  it('reads a combo max loss and names the set', () => {
    const legs = [
      leg({ strike: '90', side: 'long', averageOpen: '0.50', averageClose: '0.05' }),
      leg({ strike: '95', side: 'short', averageOpen: '1.40', averageClose: '0.20' }),
      leg({
        right: 'call',
        strike: '105',
        side: 'short',
        averageOpen: '1.30',
        averageClose: '0.25',
      }),
      leg({
        right: 'call',
        strike: '110',
        side: 'long',
        averageOpen: '0.45',
        averageClose: '0.05',
      }),
    ];
    const s = optionStory({
      legs,
      openedOn: '2026-12-01',
      opens: 1,
      entryDetail: { combo: { legs: [], sets: '1', maxLoss: '325.00' } },
      exitDetail: null,
    });
    expect(s).toMatchObject({
      structure: 'Iron condor',
      kind: 'credit',
      entryNet: '175.00',
      exitNet: '-35.00',
      maxLoss: '325.00',
    });
  });

  it('names common shapes and leaves several sales unpriced', () => {
    const credit = { credit: true };
    expect(
      optionStructure([leg({ side: 'short' }), leg({ strike: '730', side: 'long' })], credit),
    ).toBe('Put credit spread');
    expect(
      optionStructure(
        [leg({ right: 'call', side: 'long' }), leg({ right: 'call', strike: '750' })],
        { credit: false },
      ),
    ).toBe('Call debit spread');
    expect(optionStructure([leg(), leg({ right: 'call' })], credit)).toBe('Short straddle');
    expect(optionStructure([leg(), leg({ right: 'call', strike: '760' })], credit)).toBe(
      'Short strangle',
    );
    const s = optionStory({
      legs: [leg(), leg({ strike: '735' })],
      openedOn: '2026-12-01',
      opens: 2,
      entryDetail: { sold: { kind: 'cash_secured_put', maxLoss: '1', buyingPower: '1' } },
      exitDetail: null,
    });
    expect(s).toMatchObject({ structure: '2 option trades', dteAtEntry: null, maxLoss: null });
  });
});
