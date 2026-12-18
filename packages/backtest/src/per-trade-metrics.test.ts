import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
import { perTradeMetrics } from './metrics';
import type { BacktestTrade } from './results';
import {
  A,
  close,
  compare,
  constant,
  dailyBars,
  INSTRUMENTS,
  inputs,
  leg,
  loaded,
  strategy,
  type Row,
} from './test-utils';

const trade = (
  netPnl: string,
  returnPct: string,
  entryValue: string,
  entryTime: string,
  exitTime: string,
): BacktestTrade => ({
  cycle: 1,
  status: 'closed',
  entryTime,
  exitTime,
  legs: [],
  grossPnl: netPnl,
  costs: '0',
  netPnl,
  returnPct,
  entryValue,
});

describe('per-trade metrics (N783, spec Dec 18 P1-4)', () => {
  it('averages returns, takes expectancy in dollars and on the money put in, and the median hold', () => {
    const m = perTradeMetrics([
      trade('100', '10', '1000', '2026-01-02T15:00:00Z', '2026-01-04T15:00:00Z'),
      trade('-50', '-1', '5000', '2026-01-05T15:00:00Z', '2026-01-06T15:00:00Z'),
      trade('30', '3', '1000', '2026-01-07T15:00:00Z', '2026-01-12T15:00:00Z'),
    ]);
    expect(m).toEqual({
      trades: 3,
      averageReturnPct: '4',
      expectancy: '26.67',
      expectancyPct: '1.14',
      medianHoldDays: '2',
    });
  });

  it('says nothing for a run with no closed trade', () => {
    expect(perTradeMetrics([])).toEqual({
      trades: 0,
      averageReturnPct: null,
      expectancy: null,
      expectancyPct: null,
      medianHoldDays: null,
    });
  });

  it('gives the same return per trade at $100,000 and $100,000,000 (S00417-style sizing)', () => {
    const FROM = '2026-11-18';
    const rows: Row[] = [
      // Volume deep enough that a $10,000,000 order fills in one bar.
      [100, 100, 100, 100, 1e9],
      [101, 101, 101, 101, 1e9],
      [101.37, 102, 100, 101.37, 1e9],
      [104.11, 104.11, 104.11, 104.11, 1e9],
      [99.5, 99.5, 99.5, 99.5, 1e9],
      [98.2, 98.2, 98.2, 98.2, 1e9],
      [103.9, 103.9, 103.9, 103.9, 1e9],
      [107.3, 107.3, 107.3, 107.3, 1e9],
    ];
    const run = (capital: string) => {
      const def = strategy(
        compare(close(A), 'gt', constant('100.5')),
        [leg('buy-a', { quantity: { type: 'pct_capital', value: '10', rounding: 'down' } })],
        compare(close(A), 'gt', constant('104')),
        [leg('sell-a', { side: 'close' })],
      );
      def.initialCapital = capital;
      // Limits at their capital-relative defaults, as the editor saves them.
      def.risk = {
        ...def.risk,
        maxOrderNotional: capital,
        maxStrategyExposure: String(Number(capital) * 2.5),
      };
      return simulate({
        definition: def,
        instruments: INSTRUMENTS,
        inputs: inputs(FROM, '2026-11-30', { initialCapital: capital }),
        data: loaded({ [A]: dailyBars(FROM, rows) }),
      });
    };
    const small = run('100000').metrics.perTrade!;
    const big = run('100000000').metrics.perTrade!;
    expect(small.trades).toBeGreaterThan(0);
    expect(big.trades).toBe(small.trades);
    expect(Math.abs(Number(big.averageReturnPct) - Number(small.averageReturnPct))).toBeLessThan(
      0.05,
    );
    expect(Math.abs(Number(big.expectancyPct) - Number(small.expectancyPct))).toBeLessThan(0.05);
    expect(big.medianHoldDays).toBe(small.medianHoldDays);
  });
});
