import type { PerformanceTradeDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import { optionsReviews } from './options-review';

let n = 0;
const story = { structure: 'Cash-secured put' } as unknown as NonNullable<
  PerformanceTradeDto['option']
>;
const trade = (over: Partial<PerformanceTradeDto>): PerformanceTradeDto =>
  ({
    cycleId: `c${++n}`,
    seq: n,
    strategyId: 's75',
    strategyName: 'Wheel SPY',
    strategyNumber: 'S00075-ED',
    machine: false,
    closedAt: '2026-12-01T18:40:05Z',
    net: '97.92',
    daysHeld: 1,
    ending: { code: 'manual', label: 'Closed by you', detail: null },
    option: story,
    ...over,
  }) as PerformanceTradeDto;

describe('options review strip (cycle-records brief v0.2 §4.5)', () => {
  it('sums the completed records and groups them by ending, adding up to the total', () => {
    const trades = [
      trade({}),
      trade({
        net: '-30.10',
        daysHeld: 4,
        ending: { code: 'block_stop', label: 'Stop', detail: null },
      }),
      trade({
        net: '12.05',
        daysHeld: 3,
        ending: { code: 'manual', label: 'Closed by you', detail: null },
      }),
      // Open: not completed.
      trade({ closedAt: null, net: null, ending: null }),
      // A stock strategy: no strip.
      trade({ strategyId: 'stock', option: null }),
    ];
    const [r, ...rest] = optionsReviews(trades);
    expect(rest).toEqual([]);
    expect(r).toMatchObject({
      strategyNumber: 'S00075-ED',
      completed: 3,
      wins: 2,
      winRatePct: '66.67',
      net: '79.87',
      averageNet: '26.62',
      averageDaysHeld: '2.67',
      byEnding: [
        { label: 'Closed by you', cycles: 2, net: '109.97' },
        { label: 'Stop', cycles: 1, net: '-30.10' },
      ],
    });
    const groups = r?.byEnding.reduce((s, g) => s + Number(g.net), 0) ?? 0;
    expect(groups.toFixed(2)).toBe(r?.net);
  });

  it('F1: one completed cycle, one win, +$97.92 closed by you', () => {
    expect(optionsReviews([trade({})])[0]).toMatchObject({
      completed: 1,
      winRatePct: '100.00',
      net: '97.92',
      byEnding: [{ label: 'Closed by you', cycles: 1, net: '97.92' }],
    });
  });
});
