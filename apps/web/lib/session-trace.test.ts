import type { SessionTraceRow } from '@tm/backtest';
import type { BacktestRunSummaryDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import {
  backtestCounts,
  closestCheck,
  entryCheckIds,
  nearestStop,
  pct,
  sharePct,
  stopKinds,
  traceYears,
} from './session-trace';

const row = (time: string, over: Partial<SessionTraceRow> = {}): SessionTraceRow => ({
  time,
  open: 100,
  high: 101,
  low: 99,
  close: 100,
  ret: null,
  next: [null, null, null, null],
  quantity: 0,
  value: 0,
  equity: 100_000,
  pnl: 0,
  ...over,
});

describe('session trace view helpers (N997)', () => {
  it('lists years in New York time, checks in order and the stops used', () => {
    const rows = [
      row('2021-12-31T21:00:00.000Z', {
        entry: { truth: false, checks: [{ id: 'a', truth: false, left: 1, right: 2, dist: -0.5 }] },
      }),
      row('2022-01-03T21:00:00.000Z', {
        entry: {
          truth: true,
          outcome: 'fired',
          checks: [
            { id: 'a', truth: true, left: 3, right: 2, dist: 0.5 },
            { id: 'b', truth: true, left: 101, right: 100, dist: 0.01 },
          ],
        },
        stops: [
          { kind: 'strategy_trail', level: 99_000, reads: 100_000, dist: 0.01 },
          { kind: 'atr_stop', level: 95, reads: 100, dist: 0.05 },
        ],
      }),
    ];
    expect(traceYears(rows)).toEqual(['2021', '2022']);
    expect(entryCheckIds(rows)).toEqual(['a', 'b']);
    expect(stopKinds(rows)).toEqual(['atr_stop', 'strategy_trail']);
    expect(closestCheck(rows[1]!)).toEqual({ id: 'b', dist: 0.01, truth: true });
    expect(nearestStop(rows[1]!)).toEqual({ kind: 'strategy_trail', dist: 0.01 });
    expect(closestCheck(row('x'))).toBeNull();
  });

  it('writes signed percents', () => {
    expect(sharePct(0.0123)).toBe('+1.23%');
    expect(sharePct(-0.5, 1)).toBe('−50.0%');
    expect(sharePct(null)).toBe('—');
    expect(pct(1.5)).toBe('+1.50%');
    expect(pct(0)).toBe('0.00%');
  });

  it('counts completed back tests and their rule versions', () => {
    const r = (status: string, definitionHash: string) =>
      ({ status, definitionHash }) as BacktestRunSummaryDto;
    expect(
      backtestCounts([
        r('completed', 'h1'),
        r('completed', 'h1'),
        r('completed', 'h2'),
        r('failed', 'h3'),
      ]),
    ).toEqual({ runs: 3, versions: 2 });
    expect(backtestCounts(null)).toEqual({ runs: 0, versions: 0 });
  });
});
