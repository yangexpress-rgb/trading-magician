import type { BacktestMetrics, StoredMarketComparison } from '@tm/backtest';
import type { BacktestRunSummaryDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import { agentMetrics, agentRun, agentVsSpy } from './no-market-data';
import { AGENT_TOOLS, toolListing } from './tools';

/** N964 (ADR 0246): AI tools read no Alpaca market data and nothing built from it. */

const metrics: BacktestMetrics = {
  initialCapital: '10000',
  finalEquity: '11234.56',
  netReturnPct: '12.35',
  grossReturnPct: '12.90',
  maxDrawdownPct: '-4.10',
  winRatePct: '55.00',
  profitFactor: '1.80',
  sharpe: '1.20',
  cycles: 20,
  closedCycles: 19,
  orders: 40,
  fills: 40,
  commission: '12.34',
  slippage: '5.67',
  borrow: '0',
  averageExposurePct: '61.00',
  perTrade: {
    trades: 19,
    averageReturnPct: '0.62',
    expectancy: '61.73',
    expectancyPct: '0.60',
    medianHoldDays: '3.00',
  },
  stoppedBars: {
    positions: [
      {
        symbol: 'XYZ',
        lastDay: '2026-03-02',
        nextDay: null,
        quantity: '10',
        price: '43.21',
        value: '432.10',
      },
    ],
  } as unknown as NonNullable<BacktestMetrics['stoppedBars']>,
};

const vsMarket = {
  version: 1,
  versionAt: '2026-01-01T00:00:00Z',
  perTrade: [
    {
      key: 'all',
      all: {
        trades: 19,
        months: 8,
        averageReturnPct: 0.62,
        tooFew: false,
        against: [
          {
            benchmark: 'SPY',
            sameDaysPct: 0.31,
            differencePct: 0.31,
            differenceT: 1.4,
            allWindowsPct: 0.2,
            timingPct: 0.11,
            timingT: 0.5,
          },
        ],
      },
      before: null,
      after: null,
    },
  ],
  leveraged: [],
  timingOnly: [],
  leftOut: 0,
  window: {
    from: '2026-01-02',
    to: '2026-06-30',
    strategy: { netReturnPct: 12.35, maxDrawdownPct: -4.1 },
    spy: { netReturnPct: 8.2, maxDrawdownPct: -7.3 },
    spyAtExposure: { netReturnPct: 5.0, maxDrawdownPct: -4.5, exposurePct: 61 },
    line: [['2026-01-02', 10000]],
  },
} as StoredMarketComparison;

/** Dollar amounts and prices that must never reach an agent. */
const AMOUNTS = ['11234.56', '12.34', '5.67', '61.73', '43.21', '432.10', '1.80', '1.2', '8.2'];

describe('back test results for AI tools (N964)', () => {
  it('keeps whole-run percentages and counts, and no dollars or prices', () => {
    const out = agentMetrics(metrics);
    expect(out).toEqual({
      netReturnPct: '12.35',
      grossReturnPct: '12.90',
      maxDrawdownPct: '-4.10',
      winRatePct: '55.00',
      averageExposurePct: '61.00',
      cycles: 20,
      closedCycles: 19,
      orders: 40,
      fills: 40,
      perTrade: { trades: 19, averageReturnPct: '0.62', medianHoldDays: '3.00' },
    });
    for (const a of AMOUNTS) expect(JSON.stringify(out)).not.toContain(a);
  });

  it('gives the run against SPY as one difference in %, with its t grouped by month (N982)', () => {
    expect(agentVsSpy(vsMarket)).toEqual({ differencePct: 0.31, t: 1.4, trades: 19 });
    expect(agentVsSpy(null)).toBeNull();
  });

  it('reads a run through an allow-list, so new fields stay out', () => {
    const run = {
      id: 'r1',
      strategyId: 's1',
      versionNo: 1,
      status: 'completed',
      metrics,
      vsMarket,
      dataVersions: ['alpaca-sip-1d:SPY:2026-06-30:abc'],
      progress: null,
      outcome: { outcome: 'traded', flags: [], rejected: [], reason: null },
      somethingNew: { lastPrice: '612.34' },
    } as unknown as BacktestRunSummaryDto;
    const text = JSON.stringify(agentRun(run));
    for (const a of [...AMOUNTS, '612.34', 'alpaca-sip-1d']) expect(text).not.toContain(a);
    expect(text).toContain('12.35');
  });
});

describe('the tool list (N964)', () => {
  it('has no screener, positions, orders or fills', () => {
    const names = AGENT_TOOLS.map((t) => t.name);
    for (const gone of ['screen_stocks', 'get_positions', 'list_orders', 'list_fills'])
      expect(names).not.toContain(gone);
  });

  it('says in the read tools that Alpaca market data is left out', () => {
    for (const name of [
      'list_backtests',
      'get_backtest',
      'get_paper_accounts',
      'get_strategy_performance',
      'get_reconciliation',
      'get_screen_context',
    ]) {
      const t = AGENT_TOOLS.find((x) => x.name === name)!;
      expect(toolListing(t).description, name).toMatch(/Alpaca market data/);
    }
  });
});
