import type { BacktestRunSummaryDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import { heldFigures, massTestSets, setProgress, summariseSeries } from './mass-test';

const run = (
  id: string,
  set: string | null,
  place: number,
  status: BacktestRunSummaryDto['status'] = 'completed',
): BacktestRunSummaryDto =>
  ({
    id,
    status,
    createdAt: set === 'b' ? '2027-01-02T00:00:00Z' : '2027-01-01T00:00:00Z',
    massTest: set ? { id: set, run: place, runs: 3, each: '1y' } : null,
  }) as unknown as BacktestRunSummaryDto;

describe('Mass Test sets (N995)', () => {
  it('groups runs by set, newest set first, latest period first', () => {
    const sets = massTestSets([
      run('b2', 'b', 2),
      run('b1', 'b', 1),
      run('single', null, 0),
      run('a3', 'a', 3),
      run('a1', 'a', 1),
    ]);
    expect(sets.map((s) => [s.id, s.runs.map((r) => r.id)])).toEqual([
      ['b', ['b1', 'b2']],
      ['a', ['a1', 'a3']],
    ]);
  });

  it('counts finished runs, canceled ones too', () => {
    const [set] = massTestSets([
      run('1', 'a', 1, 'completed'),
      run('2', 'a', 2, 'running'),
      run('3', 'a', 3, 'canceled'),
    ]);
    expect(setProgress(set!)).toEqual({ done: 2, active: 1 });
  });

  it('reads the periods together', () => {
    expect(
      summariseSeries([
        { run: 1, figures: { netReturnPct: 10, maxDrawdownPct: 5 } },
        { run: 2, figures: { netReturnPct: -4, maxDrawdownPct: 12 } },
        { run: 3, figures: { netReturnPct: 6, maxDrawdownPct: 3 } },
        { run: 4, figures: null },
      ]),
    ).toEqual({
      periods: 3,
      positive: 2,
      averagePct: 4,
      medianPct: 6,
      worstPct: -4,
      worstRun: 2,
      worstDrawdownPct: 12,
    });
    expect(summariseSeries([{ run: 1, figures: null }])).toBeNull();
  });

  it('takes SPY and QQQ held from the run against the market, when there', () => {
    const r = {
      vsMarket: {
        version: 1,
        window: {
          spy: { netReturnPct: 18, maxDrawdownPct: 9 },
          qqq: { netReturnPct: 25, maxDrawdownPct: 13 },
        },
      },
    } as unknown as BacktestRunSummaryDto;
    expect(heldFigures(r, 'spy')).toEqual({ netReturnPct: 18, maxDrawdownPct: 9 });
    expect(heldFigures(r, 'qqq')).toEqual({ netReturnPct: 25, maxDrawdownPct: 13 });
    expect(
      heldFigures({ vsMarket: { version: 1, unavailable: 'x' } } as BacktestRunSummaryDto, 'spy'),
    ).toBeNull();
  });
});
