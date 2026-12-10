import type { RuntimeSummaryDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import {
  activeToday,
  byGainDesc,
  countRuntimeFilters,
  emptyRuntimeFilters,
  matchesQuick,
  matchesRuntime,
  parseBound,
  parseRuntimeView,
  winRate,
  type RuntimeListFilters,
} from './runtime-list';
import { RUNTIME_STATUS, runtimeShownStatus } from './order-text';

const NOW = Date.parse('2026-11-19T15:00:00Z');
const DAY = 86_400_000;

function run(over: Partial<RuntimeSummaryDto> = {}): RuntimeSummaryDto {
  return {
    id: 'r1',
    strategyId: 's1',
    strategyName: 'VIX fear-buy SPY',
    strategyNumber: 'S00041-ED',
    category: 'stock_etf',
    status: 'running',
    pauseReason: null,
    awaitingConfirmation: false,
    accountId: 'a1',
    accountName: 'Alpaca paper ••••4BD4',
    accountMode: 'paper',
    fallbackFeed: null,
    startedAt: new Date(NOW - 2 * DAY).toISOString(),
    stoppedAt: null,
    workingOrders: 0,
    machine: false,
    cycles: { completed: 4, active: 1, rejected: 2, entering: 0 },
    completedToday: 2,
    rejectedToday: 1,
    today: { pnl: '-40.00', realized: '10.00', unrealized: '-50.00', pct: '-0.80' },
    realizedPnl: '125.50',
    wins: 3,
    allRuns: { runs: 1, completed: 4, rejected: 2, wins: 3, realizedPnl: '125.50' },
    lastEntryAt: new Date(NOW - DAY / 2).toISOString(),
    stateLabel: 'Holding',
    stateSince: new Date(NOW - DAY / 2).toISOString(),
    equity: '10125.50',
    startingCapital: '10000.00',
    holdingsValue: '0.00',
    cash: '10125.50',
    gainPct: '1.26',
    ...over,
  };
}

const filters = (over: Partial<RuntimeListFilters> = {}): RuntimeListFilters => ({
  ...emptyRuntimeFilters(),
  ...over,
});

const ranges = (key: keyof RuntimeListFilters['ranges'], min: string, max: string) => ({
  ...emptyRuntimeFilters().ranges,
  [key]: { min, max },
});

describe('Strategies in execution list (N304, N415)', () => {
  it('opens as a list unless the cards were chosen', () => {
    expect(parseRuntimeView(null)).toBe('list');
    expect(parseRuntimeView('cards')).toBe('cards');
    expect(parseRuntimeView('junk')).toBe('list');
  });

  it('keeps every run with no filter set', () => {
    expect(countRuntimeFilters(filters())).toBe(0);
    expect(matchesRuntime(run(), filters(), NOW)).toBe(true);
  });

  it('a run waiting on Confirm Start is never shown or filtered as Running (N462)', () => {
    const waiting = run({ awaitingConfirmation: true });
    expect(runtimeShownStatus(waiting)).toBe('awaiting_confirmation');
    expect(RUNTIME_STATUS[runtimeShownStatus(waiting)].label).toBe(
      'Awaiting confirmation to start',
    );
    expect(matchesRuntime(waiting, filters({ status: 'running' }), NOW)).toBe(false);
    expect(matchesRuntime(waiting, filters({ status: 'awaiting_confirmation' }), NOW)).toBe(true);
    // Confirmed: Running, as before; a pause still shows as Paused.
    expect(runtimeShownStatus(run())).toBe('running');
    expect(matchesRuntime(run(), filters({ status: 'running' }), NOW)).toBe(true);
    expect(runtimeShownStatus(run({ status: 'paused', awaitingConfirmation: true }))).toBe(
      'paused',
    );
  });

  it('filters by number and name text, ignoring case', () => {
    expect(matchesRuntime(run(), filters({ number: 's00041' }), NOW)).toBe(true);
    expect(matchesRuntime(run(), filters({ number: 'S00042' }), NOW)).toBe(false);
    expect(matchesRuntime(run({ strategyNumber: null }), filters({ number: 'S' }), NOW)).toBe(
      false,
    );
    expect(matchesRuntime(run(), filters({ strategy: 'fear' }), NOW)).toBe(true);
    expect(matchesRuntime(run(), filters({ strategy: 'calm' }), NOW)).toBe(false);
  });

  it('filters by status and by when it started or last entered', () => {
    expect(matchesRuntime(run(), filters({ status: 'paused' }), NOW)).toBe(false);
    expect(matchesRuntime(run({ status: 'paused' }), filters({ status: 'paused' }), NOW)).toBe(
      true,
    );
    expect(matchesRuntime(run(), filters({ started: '1d' }), NOW)).toBe(false);
    expect(matchesRuntime(run(), filters({ started: '7d' }), NOW)).toBe(true);
    expect(matchesRuntime(run(), filters({ started: 'older' }), NOW)).toBe(false);
    expect(matchesRuntime(run(), filters({ lastEntry: '1d' }), NOW)).toBe(true);
    expect(matchesRuntime(run(), filters({ lastEntry: 'none' }), NOW)).toBe(false);
    expect(matchesRuntime(run({ lastEntryAt: null }), filters({ lastEntry: 'none' }), NOW)).toBe(
      true,
    );
    expect(matchesRuntime(run({ lastEntryAt: null }), filters({ lastEntry: '30d' }), NOW)).toBe(
      false,
    );
  });

  it('filters numbers by at least / at most, reading $ and %', () => {
    expect(matchesRuntime(run(), filters({ ranges: ranges('rejected', '1', '') }), NOW)).toBe(true);
    expect(matchesRuntime(run(), filters({ ranges: ranges('rejected', '', '1') }), NOW)).toBe(
      false,
    );
    expect(matchesRuntime(run(), filters({ ranges: ranges('pnl', '$100', '') }), NOW)).toBe(true);
    expect(matchesRuntime(run(), filters({ ranges: ranges('pnl', '', '−1') }), NOW)).toBe(false);
    expect(matchesRuntime(run(), filters({ ranges: ranges('winRate', '75%', '') }), NOW)).toBe(
      true,
    );
    expect(matchesRuntime(run(), filters({ ranges: ranges('winRate', '80', '') }), NOW)).toBe(
      false,
    );
    expect(countRuntimeFilters(filters({ ranges: ranges('pnl', '1', '') }))).toBe(1);
    // Today's columns (N326, N327).
    expect(matchesRuntime(run(), filters({ ranges: ranges('completedToday', '1', '') }), NOW)).toBe(
      true,
    );
    expect(matchesRuntime(run(), filters({ ranges: ranges('completedToday', '3', '') }), NOW)).toBe(
      false,
    );
    expect(matchesRuntime(run(), filters({ ranges: ranges('rejectedToday', '2', '') }), NOW)).toBe(
      false,
    );
    expect(matchesRuntime(run(), filters({ ranges: ranges('todayPnl', '', '0') }), NOW)).toBe(true);
    expect(matchesRuntime(run(), filters({ ranges: ranges('todayPnl', '$0', '') }), NOW)).toBe(
      false,
    );
  });

  it('leaves out runs with no win rate when the win rate is filtered', () => {
    const fresh = run({
      cycles: { completed: 0, active: 0, rejected: 0, entering: 0 },
      wins: 0,
      allRuns: { runs: 1, completed: 0, rejected: 0, wins: 0, realizedPnl: '0.00' },
    });
    expect(winRate(fresh)).toBeNull();
    expect(matchesRuntime(fresh, filters({ ranges: ranges('winRate', '0', '') }), NOW)).toBe(false);
  });

  it('Win rate, Completed, Rejected and Realized P/L count every run of the strategy (N677)', () => {
    // S00039-SD on Dec 9: this run 1 of 1 won (+$70.61); all runs 19 of 60 (-$746.06).
    const s39 = run({
      cycles: { completed: 1, active: 10, rejected: 270, entering: 86 },
      wins: 1,
      realizedPnl: '70.61',
      allRuns: { runs: 2, completed: 60, rejected: 300, wins: 19, realizedPnl: '-746.06' },
    });
    expect(winRate(s39)?.toFixed(1)).toBe('31.7');
    expect(matchesRuntime(s39, filters({ ranges: ranges('winRate', '50', '') }), NOW)).toBe(false);
    expect(matchesRuntime(s39, filters({ ranges: ranges('completed', '60', '') }), NOW)).toBe(true);
    expect(matchesRuntime(s39, filters({ ranges: ranges('pnl', '0', '') }), NOW)).toBe(false);
    expect(matchesQuick(s39, filters({ profitable: true }), '2026-12-09')).toBe(false);
    // Active and Entering stay this run's.
    expect(matchesRuntime(s39, filters({ ranges: ranges('entering', '86', '86') }), NOW)).toBe(
      true,
    );
  });

  it('ignores a bound it cannot read yet', () => {
    expect(parseBound('-')).toBeNull();
    expect(parseBound('')).toBeUndefined();
    expect(parseBound('$1,200')).toBe(1200);
    expect(matchesRuntime(run(), filters({ ranges: ranges('pnl', '-', '') }), NOW)).toBe(true);
  });

  it('quick filters by type, today and overall results (N415)', () => {
    const today = '2026-11-19';
    const idle = run({
      cycles: { completed: 4, active: 0, rejected: 2, entering: 0 },
      completedToday: 0,
      rejectedToday: 0,
      lastEntryAt: new Date(NOW - 3 * DAY).toISOString(),
    });
    expect(activeToday(run(), today)).toBe(true);
    expect(activeToday(idle, today)).toBe(false);
    expect(matchesQuick(run(), filters({ type: 'options' }), today)).toBe(false);
    expect(matchesQuick(run(), filters({ type: 'stock_etf' }), today)).toBe(true);
    expect(matchesQuick(idle, filters({ activeToday: true }), today)).toBe(false);
    // Today's return is -$40, realized P/L +$125.50.
    expect(matchesQuick(run(), filters({ profitableToday: true }), today)).toBe(false);
    expect(matchesQuick(run(), filters({ profitable: true }), today)).toBe(true);
    expect(countRuntimeFilters(filters({ type: 'options', profitable: true }))).toBe(2);
    expect(matchesRuntime(run(), filters({ profitableToday: true }), NOW, today)).toBe(false);
  });
});

describe('byGainDesc (N544)', () => {
  it('puts the highest Gain % first and runs without one last', () => {
    const runs = [
      run({ id: 'a', gainPct: '-0.90' }),
      run({ id: 'b', gainPct: null }),
      run({ id: 'c', gainPct: '1.26' }),
      run({ id: 'd', gainPct: '0.00' }),
    ];
    expect(runs.sort(byGainDesc).map((r) => r.id)).toEqual(['c', 'd', 'a', 'b']);
  });
});
