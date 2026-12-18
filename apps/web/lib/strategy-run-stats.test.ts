import type { PerformanceTradeDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import { strategyRunStats } from './strategy-run-stats';

let n = 0;
const trade = (over: Partial<PerformanceTradeDto>): PerformanceTradeDto =>
  ({
    cycleId: `c${++n}`,
    seq: n,
    strategyId: 's1',
    machine: false,
    closedAt: '2026-12-01T18:40:05Z',
    net: '100.00',
    returnPct: '2.00',
    daysHeld: 2,
    ...over,
  }) as PerformanceTradeDto;

describe('strategy run stats (N615)', () => {
  it('counts completed and open cycles, wins, losses and the averages', () => {
    const s = strategyRunStats([
      trade({}),
      trade({ net: '-40.10', returnPct: '-1.00', daysHeld: 4 }),
      trade({ net: '20.06', returnPct: null, daysHeld: 3 }),
      trade({ closedAt: null, net: null, returnPct: null }),
      trade({ machine: true, net: '500.00' }),
    ]);
    expect(s).toMatchObject({
      cycles: 4,
      completed: 3,
      open: 1,
      wins: 2,
      losses: 1,
      winRatePct: '66.67',
      net: '79.96',
      averageNet: '26.65',
      averageWin: '60.03',
      averageLoss: '-40.10',
      averageReturnPct: '0.50',
      averageDaysHeld: '3.00',
      best: '100.00',
      worst: '-40.10',
      profitFactor: '2.99',
      machineCycles: 1,
    });
  });

  it('has no rates or averages with nothing completed', () => {
    const s = strategyRunStats([trade({ closedAt: null, net: null })]);
    expect(s.winRatePct).toBeNull();
    expect(s.averageNet).toBeNull();
    expect(s.best).toBeNull();
    expect(s.net).toBe('0.00');
    expect(s.profitFactor).toBeNull();
  });
});
