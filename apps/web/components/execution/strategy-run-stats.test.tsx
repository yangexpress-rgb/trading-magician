import type { BacktestMetrics } from '@tm/backtest';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { strategyRunStats } from '@/lib/strategy-run-stats';
import { liveBesideBacktest, StrategyRunStatsCard } from './strategy-run-stats';

const metrics: BacktestMetrics = {
  initialCapital: '10000',
  finalEquity: '11250.5',
  netReturnPct: '12.51',
  grossReturnPct: '12.9',
  maxDrawdownPct: '4.2',
  winRatePct: '62.5',
  profitFactor: '1.84',
  sharpe: '1.1',
  cycles: 9,
  closedCycles: 8,
  orders: 18,
  fills: 18,
  commission: '0',
  slippage: '3.1',
  borrow: '0',
  averageExposurePct: '40',
};
const bt = { runId: 'r1', versionNo: 3, finishedAt: '2026-12-10T21:00:00Z', metrics };

describe('live beside the back test (N780, spec Dec 18 P1-1)', () => {
  it('sets the figures both measure the same way side by side', () => {
    const rows = liveBesideBacktest(strategyRunStats([]), bt);
    expect(rows).toEqual([
      { label: 'Completed cycles', live: '0', backtest: '8' },
      { label: 'Win rate', live: '—', backtest: '62.50%' },
      { label: 'Profit factor', live: '—', backtest: '1.84' },
      { label: 'Net P/L', live: '$0.00', backtest: '+$1,250.50' },
    ]);
  });

  it('shows the back test on the card only when there is one', () => {
    const stats = strategyRunStats([]);
    const withBt = renderToStaticMarkup(
      <StrategyRunStatsCard stats={stats} backtest={bt} strategyId="s1" />,
    );
    expect(withBt).toContain('Beside the back test of version 3');
    expect(withBt).toContain('/strategy-lab/s1?run=r1');
    expect(renderToStaticMarkup(<StrategyRunStatsCard stats={stats} />)).not.toContain(
      'live-beside-backtest',
    );
  });
});
