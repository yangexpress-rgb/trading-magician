import { runFailure, type BacktestMetrics } from '@tm/backtest';
import { describe, expect, it } from 'vitest';
import { BACKTEST_WAITING_TEXT } from '@tm/db';
import { studioContactText } from '@/app/(app)/settings/research-storage/backtest-runner-text';
import {
  WAITING_TEXT,
  EARLY_HOURLY_BARS_TEXT,
  earlyHourlyBarsNote,
  ranOnText,
  barsFromStrategy,
  atOnceText,
  describeRun,
  failureText,
  membershipText,
  membersAsOfText,
  DIRECTION_WORDS,
  tradeDirection,
  activeRunText,
  formatMarketTime,
  formatPct,
  formatSignedMoney,
  linePath,
  atrStopText,
  sizingText,
  metricTiles,
  PER_TRADE_LABELS,
  orderedWarnings,
  thin,
  withOutcome,
} from './backtest-text';

const metrics: BacktestMetrics = {
  initialCapital: '100000',
  finalEquity: '104250.5',
  netReturnPct: '4.25',
  grossReturnPct: '4.4',
  maxDrawdownPct: '3.1',
  winRatePct: '55.56',
  profitFactor: '1.8',
  sharpe: null,
  cycles: 9,
  closedCycles: 9,
  orders: 18,
  fills: 18,
  commission: '0',
  slippage: '140.2',
  borrow: '9.8',
  averageExposurePct: '12.5',
};

describe('back-test text', () => {
  it('signs returns and amounts in words, not only colour', () => {
    expect(formatPct('4.25', true)).toBe('+4.25%');
    expect(formatPct('-1.5', true)).toBe('−1.50%');
    expect(formatPct(null)).toBe('—');
    expect(formatSignedMoney('-22')).toBe('−$22.00');
    expect(formatSignedMoney('97.9')).toBe('+$97.90');
  });

  it('builds the §7.3 tiles', () => {
    const tiles = Object.fromEntries(metricTiles(metrics).map((t) => [t.label, t]));
    expect(tiles['Net return']).toEqual({
      label: 'Net return',
      value: '+4.25%',
      sign: '4.25',
      detail: '$100,000.00 → $104,250.50',
    });
    expect(tiles['Sharpe ratio']?.detail).toBe('Needs 20 trading days');
    expect(tiles['Costs']?.value).toBe('$150.00');
    expect(tiles['Cycles']?.detail).toBe('Filled: 9 closed · 18 orders, 18 fills');
  });

  it('shows the Cycles tile in its parts: closed and open at the end (N731)', () => {
    const t = metricTiles({
      ...metrics,
      cycles: 1368,
      closedCycles: 1366,
      orders: 4000,
      fills: 2800,
    });
    const c = t.find((x) => x.label === 'Cycles');
    expect(c?.value).toBe('1,368');
    expect(c?.detail).toBe('Filled: 1,366 closed, 2 open at the end · 4,000 orders, 2,800 fills');
    const old = metricTiles({ ...metrics, closedCycles: undefined as unknown as number });
    expect(old.find((x) => x.label === 'Cycles')?.detail).toBe('18 orders, 18 fills');
  });

  it('shows per-trade figures beside the portfolio ones (N783, spec Dec 18 P1-4)', () => {
    const tiles = Object.fromEntries(
      metricTiles({
        ...metrics,
        perTrade: {
          trades: 9,
          averageReturnPct: '1.2',
          expectancy: '-15.5',
          expectancyPct: '-0.31',
          medianHoldDays: '3.5',
        },
      }).map((t) => [t.label, t]),
    );
    expect(tiles['Return per trade']).toMatchObject({
      value: '+1.20%',
      detail: "Average, on each trade's entry value · 9 closed trades",
    });
    expect(tiles['Expectancy']).toMatchObject({
      value: '−$15.50',
      detail: 'Average net P/L per closed trade · −0.31% of the money put in',
    });
    expect(tiles['Median hold']?.value).toBe('3.50 days');
    // Runs from before these figures show none.
    expect(metricTiles(metrics).some((t) => PER_TRADE_LABELS.has(t.label))).toBe(false);
  });

  it('shows the result a second time with stopped stocks at zero, naming each (N800)', () => {
    const position = { nextDay: null, quantity: '10', price: '70', value: '700' };
    const tiles = metricTiles({
      ...metrics,
      stoppedBars: {
        positions: [
          { ...position, symbol: 'SBNY', lastDay: '2023-03-10' },
          { ...position, symbol: 'SBNY', lastDay: '2023-03-10' },
          { ...position, symbol: 'FRC', lastDay: '2023-04-28' },
        ],
        finalEquityAtZero: '8325',
        netReturnPctAtZero: '-16.75',
      },
    });
    expect(tiles[0]?.label).toBe('Net return');
    expect(tiles[1]).toMatchObject({
      label: 'Net return, stopped stocks at zero',
      value: '−16.75%',
      sign: '-16.75',
    });
    expect(tiles[1]?.detail).toContain(
      'at their last price: SBNY (Mar 10, 2023), FRC (Apr 28, 2023)',
    );
    expect(metricTiles(metrics).some((t) => t.label.includes('at zero'))).toBe(false);
  });

  it('says how many back tests are at once against the limit, and why a run failed (N785)', () => {
    expect(atOnceText(1, 2, false)).toBe(
      '1 of 2 back tests waiting or running (your limit). Runs wait their turn for a free worker.',
    );
    expect(atOnceText(3, 25, true)).toContain('(your limit as an admin)');
    expect(failureText(runFailure('The back test stopped responding and was abandoned', 2))).toBe(
      'Cause: Timed out: the worker running it stopped responding (no heartbeat for 3 minutes). Retried once; every attempt stopped responding, so it was given up after 2 attempts.',
    );
    expect(failureText(runFailure('Bars for SPY could not be loaded: 404', 1))).toBe(
      'Cause: Data: the bars or data it needs could not be loaded, or the strategy asks for data the back tester does not have. Not retried: the same inputs would fail the same way.',
    );
  });

  it('names the capital a run used and where it came from (N783)', () => {
    expect(
      describeRun({
        versionNo: 3,
        inputs: {
          from: '2023-01-03',
          to: '2023-12-29',
          interval: '1d',
          initialCapital: '123456.78',
          capitalSource: 'account',
        } as never,
      }),
    ).toBe(
      "Version 3 · Jan 3, 2023 to Dec 29, 2023 · Daily bars · $123,456.78 capital (its account's equity)",
    );
  });

  it('names the run and shows market times in New York', () => {
    expect(
      describeRun({
        versionNo: 2,
        inputs: { from: '2023-01-03', to: '2023-12-29', interval: '1d' } as never,
      }),
    ).toBe('Version 2 · Jan 3, 2023 to Dec 29, 2023 · Daily bars');
    expect(formatMarketTime('2023-01-03T14:30:00.000Z', '1d')).toBe('Jan 3, 2023');
    expect(formatMarketTime('2023-01-03T14:30:00.000Z', '1h')).toBe('Jan 3, 2023, 9:30 AM');
  });

  it('scales a line into the chart box', () => {
    const { path, min, max } = linePath([10, 20, 15], 100, 50);
    expect(min).toBe(10);
    expect(max).toBe(20);
    const ys = path
      .split(/[ML]/)
      .filter(Boolean)
      .map((p) => Number(p.trim().split(' ')[1]));
    expect(ys[0]).toBeGreaterThan(ys[1]!); // lower value sits lower on screen
    expect(path.startsWith('M0.0')).toBe(true);
    expect(path).toContain('L100.0');
    expect(linePath([5, 5], 10, 10).path).not.toContain('NaN');
  });

  it('thins long series but keeps both ends', () => {
    const t = thin(
      Array.from({ length: 2000 }, (_, i) => i),
      100,
    );
    expect(t).toHaveLength(100);
    expect(t[0]).toBe(0);
    expect(t.at(-1)).toBe(1999);
  });
});

describe('risk sizing and ATR stop text (v1.2 item 9)', () => {
  const sizing = {
    method: 'risk_atr' as const,
    equity: '100000',
    riskPct: '1',
    atrPeriod: 20,
    atr: '4.1234',
    atrMultiple: '2',
    stopDistance: '8.2468',
    riskQuantity: '121',
    quantity: '121',
  };

  it('shows each step, so the quantity checks by hand', () => {
    expect(sizingText(sizing)).toEqual([
      'Risk 1.00% of $100,000.00 equity = $1,000.00',
      'Stop distance 8.2468 = 2 × ATR(20) 4.1234',
      '$1,000.00 ÷ 8.2468 = 121 shares',
    ]);
    expect(sizingText({ ...sizing, quantity: '25', cappedBy: 'max_order_size' })[3]).toBe(
      'Capped at 25 by the maximum order size',
    );
  });

  it('shows the fixed stop level for longs and shorts', () => {
    const stop = { atr: '4.1234', atrMultiple: '2', entryPrice: '400', level: '391.7532' };
    expect(atrStopText({ ...stop, direction: 'long' })).toBe(
      'Stop 391.7532 = entry 400 − 2 × ATR 4.1234',
    );
    expect(atrStopText({ ...stop, direction: 'short', level: '408.2468' })).toBe(
      'Stop 408.2468 = entry 400 + 2 × ATR 4.1234',
    );
  });
});

describe('tradeDirection', () => {
  const leg = (phase: string, side: string) => ({ phase, side });
  it('calls a pair long and short, whatever its group says', () => {
    expect(
      tradeDirection({
        direction: 'long',
        legs: [leg('entry', 'buy'), leg('entry', 'sell_short'), leg('exit', 'sell')],
      }),
    ).toBe('long_short');
    expect(DIRECTION_WORDS.long_short).toBe('Long and short');
  });
  it('reads all-short and all-long Entry legs, and the record without fills', () => {
    expect(tradeDirection({ legs: [leg('entry', 'sell_short')] })).toBe('short');
    expect(tradeDirection({ direction: 'short', legs: [leg('entry', 'buy')] })).toBe('long');
    expect(tradeDirection({ direction: 'short', legs: [] })).toBe('short');
    expect(tradeDirection({ legs: [] })).toBe('long');
  });
});

describe('barsFromStrategy (N233)', () => {
  it('names the bars the strategy sets and their longest range', () => {
    expect(barsFromStrategy('5m', '5m')).toBe(
      "5-minute bars, set by the strategy's Check Entry, Check Exit and conditions. A 5-minute back test covers at most 6 months.",
    );
    expect(barsFromStrategy('1d', undefined)).toMatch(/^Daily bars, .* covers at most 11 years\.$/);
    expect(barsFromStrategy('5m', '1m')).toMatch(/Some conditions read every 1 minute/);
  });

  it('names 5-minute runs', () => {
    expect(
      describeRun({
        versionNo: 2,
        inputs: { from: '2025-03-03', to: '2025-03-31', interval: '5m' },
      } as never),
    ).toBe('Version 2 · Mar 3, 2025 to Mar 31, 2025 · 5-minute bars');
  });
});

describe('members as of and priceable (O207, O208)', () => {
  it('states the date, members and the priced subset', () => {
    expect(
      membershipText({
        label: 'S&P 500',
        asOf: '2026-08-18',
        pointInTime: true,
        members: 520,
        priceable: 511,
      }),
    ).toBe(
      'S&P 500 members as of 2026-08-18 (point in time): 520, priceable: 511 (9 without price history left out)',
    );
    expect(
      membershipText({
        label: 'the list',
        asOf: null,
        pointInTime: false,
        members: 5,
        priceable: 5,
      }),
    ).toBe('Members: 5, priceable: 5');
    expect(
      membershipText({
        label: 'Nasdaq 100',
        asOf: '2026-11-10',
        pointInTime: false,
        members: 101,
        priceable: 101,
      }),
    ).toBe('Nasdaq 100 members as of 2026-11-10 (today’s list): 101, priceable: 101');
  });

  it('words the form note for both kinds of group', () => {
    expect(membersAsOfText('S&P 500', { asOf: '2026-08-18', pointInTime: true })).toMatch(
      /^S&P 500 members as of 2026-08-18: each day uses that day’s members/,
    );
    expect(membersAsOfText('Dow 30', { asOf: '', pointInTime: false })).toMatch(
      /as of its first refresh: today’s list/,
    );
  });
});

describe('runs that never traded (N766)', () => {
  const zero: BacktestMetrics = {
    initialCapital: '10000',
    finalEquity: '10000',
    netReturnPct: '0',
    grossReturnPct: '0',
    maxDrawdownPct: '0',
    winRatePct: null,
    profitFactor: null,
    sharpe: null,
    cycles: 0,
    closedCycles: 0,
    orders: 0,
    fills: 0,
    commission: '0',
    slippage: '0',
    borrow: '0',
    averageExposurePct: '0',
  };

  it('shows the reason instead of 0% on the Net return tile', () => {
    const tiles = withOutcome(metricTiles(zero), {
      outcome: 'orders_rejected',
      flags: ['no_trades', 'orders_rejected'],
      rejected: [{ code: 'buying_power', count: 1 }],
      reason: '0 trades — orders rejected for buying power',
    });
    expect(tiles[0]).toMatchObject({
      label: 'Net return',
      value: '0 trades',
      detail: '0 trades — orders rejected for buying power',
    });
  });

  it('leaves a normal run untouched', () => {
    const tiles = metricTiles({ ...zero, fills: 2 });
    expect(
      withOutcome(tiles, { outcome: 'traded', flags: [], rejected: [], reason: null }),
    ).toEqual(tiles);
  });

  it('puts order problems before data notes', () => {
    const lines = orderedWarnings([
      { code: 'data:VIX: a', message: 'VIX a', count: 1 },
      { code: 'data:SPY: b', message: 'SPY b', count: 1 },
      { code: 'no_bars', message: 'No bars', count: 1 },
      { code: 'buying_power', message: 'Buying power', count: 1 },
    ]);
    expect(lines.map((l) => [l.code, l.kind])).toEqual([
      ['buying_power', 'order'],
      ['no_bars', 'other'],
      ['data:VIX: a', 'data'],
      ['data:SPY: b', 'data'],
    ]);
  });
});

describe('activeRunText (N774)', () => {
  const at = '2026-12-18T02:00:00.000Z';
  it('gives a queued run its place in line', () => {
    expect(activeRunText({ status: 'queued', queuePosition: 1, progress: null })).toBe(
      'Waiting for a worker — next in line',
    );
    expect(activeRunText({ status: 'queued', queuePosition: 4, progress: null })).toBe(
      'Waiting for a worker — 4 in line, 3 ahead',
    );
    expect(activeRunText({ status: 'queued', queuePosition: null, progress: null })).toBe(
      'Waiting for a worker…',
    );
  });

  it('gives a running run its stage and bars done of total', () => {
    expect(
      activeRunText({
        status: 'running',
        queuePosition: null,
        progress: { stage: 'simulating', done: 1234, total: 5000, at },
      }),
    ).toBe('Running the back test — 1,234 of 5,000 bars simulated (24.00%)');
    expect(
      activeRunText({
        status: 'running',
        queuePosition: null,
        progress: { stage: 'loading', done: 0, total: 0, at },
      }),
    ).toBe('Running the back test — loading bars…');
    expect(
      activeRunText({
        status: 'running',
        queuePosition: null,
        progress: { stage: 'saving', done: 5000, total: 5000, at },
      }),
    ).toBe('Running the back test — saving the results…');
    expect(activeRunText({ status: 'running', queuePosition: null, progress: null })).toBe(
      'Running the back test — loading bars…',
    );
  });
});

describe('data quality and the one-click rerun (N788)', () => {
  it('lists what was dropped, missing and stale, or says none were', async () => {
    const { dataQualityLines } = await import('./backtest-text');
    expect(
      dataQualityLines({
        dropped: [{ symbol: 'ZZZ', reason: 'no bars' }],
        gaps: [{ symbol: 'SPY', missingSessions: 2, first: '2025-03-05' }],
        staleDays: [{ symbol: 'SPY', days: 1 }],
        seriesChecked: 3,
      }),
    ).toEqual([
      'Left out (1): ZZZ, no bars.',
      'Missing sessions in 1 of 3 daily series: SPY 2 sessions (first 2025-03-05).',
      'Days with no volume (a price carried, not traded): SPY 1 day.',
    ]);
    expect(dataQualityLines({ dropped: [], gaps: [], staleDays: [], seriesChecked: 2 })).toEqual([
      'No rows dropped, gaps or days without volume in 2 daily series.',
    ]);
  });
  it('adds the intraday check and keeps daily-only wording as it was (N999)', async () => {
    const { dataQualityLines } = await import('./backtest-text');
    const none = {
      missing_bar: 0,
      missing_session: 0,
      incomplete: 0,
      duplicate: 0,
      stale: 0,
      unexpected: 0,
    };
    const hourly = {
      interval: '1h' as const,
      alignment: 'clock hours, the first bar 9:30–10:00 (7 a day, 4 on a 13:00 close)',
      seriesChecked: 2,
      sessionsChecked: 40,
      expectedBars: 277,
      earlyCloses: { sessions: 1, days: ['2025-11-28'] },
      dstChanges: ['2025-11-03'],
      counts: none,
      bySymbol: [],
      moreSymbols: 0,
      examples: [],
      affectedTrades: [],
      affectedTradeCount: 0,
    };
    expect(
      dataQualityLines({
        dropped: [],
        gaps: [],
        staleDays: [],
        seriesChecked: 0,
        intraday: [hourly],
      }),
    ).toEqual([
      'Hourly bars, clock hours, the first bar 9:30–10:00 (7 a day, 4 on a 13:00 close): 2 series, 40 sessions, 277 bars expected by the exchange calendar.',
      '1 session closed at 13:00 (2025-11-28), fewer bars by the calendar, not gaps; daylight saving time changed before 2025-11-03; bars follow New York time.',
      'No missing, incomplete, duplicate, stale or unexpected hourly bars.',
    ]);
    const found = {
      ...hourly,
      earlyCloses: { sessions: 0, days: [] },
      dstChanges: [],
      counts: { ...none, missing_bar: 2, duplicate: 1 },
      bySymbol: [
        { symbol: 'AAA', first: '2025-03-04T17:00:00.000Z', ...none, missing_bar: 2, duplicate: 1 },
      ],
      examples: (['missing_bar', 'missing_bar', 'duplicate'] as const).map((kind, i) => ({
        symbol: 'AAA',
        kind,
        at: `2025-03-0${4 + i}T17:00:00.000Z`,
        day: `2025-03-0${4 + i}`,
      })),
      affectedTrades: [
        {
          cycle: 4,
          symbol: 'AAA',
          entryTime: '2025-03-03T15:00:00.000Z',
          exitTime: '2025-03-05T15:00:00.000Z',
          issues: 1,
          kinds: ['missing_bar' as const],
          first: '2025-03-04T17:00:00.000Z',
        },
      ],
      affectedTradeCount: 1,
    };
    expect(
      dataQualityLines({
        dropped: [],
        gaps: [],
        staleDays: [],
        seriesChecked: 1,
        intraday: [found],
      }),
    ).toEqual([
      'No rows dropped, gaps or days without volume in 1 daily series.',
      'Hourly bars, clock hours, the first bar 9:30–10:00 (7 a day, 4 on a 13:00 close): 2 series, 40 sessions, 277 bars expected by the exchange calendar.',
      'Found 2 missing bars, 1 duplicate bar.',
      'By stock: AAA: 2 missing bars, 1 duplicate bar (first 2025-03-04 12:00 ET).',
      'Positions held across a finding (1): cycle 4 AAA (1 finding: missing bars; first 2025-03-04 12:00 ET).',
    ]);
    // A big group: the stored lists are cut, and the report says so.
    const big = {
      ...found,
      earlyCloses: { sessions: 25, days: Array.from({ length: 20 }, () => '2025-11-28') },
      counts: { ...none, missing_bar: 1500 },
      bySymbol: Array.from({ length: 50 }, (_, i) => ({
        symbol: `S${i}`,
        first: '2025-03-04T17:00:00.000Z',
        ...none,
        missing_bar: 30,
      })),
      moreSymbols: 30,
      examples: Array.from({ length: 100 }, () => found.examples[0]!),
      affectedTrades: Array.from({ length: 100 }, () => found.affectedTrades[0]!),
      affectedTradeCount: 340,
    };
    const { intradayQualityLines } = await import('./backtest-text');
    expect(intradayQualityLines(big).at(-1)).toBe(
      'Detail stored is cut short: the run keeps 50 of 80 stocks with findings, 100 of 340 positions held across one, the first 100 of 1,500 findings, 20 of 25 13:00 closes. The counts above cover them all.',
    );
    expect(intradayQualityLines(found).some((l) => l.startsWith('Detail stored'))).toBe(false);
  });
  it('reruns with the same dates and costs, and a capital only when it was typed', async () => {
    const { rerunInputs } = await import('./backtest-text');
    const { DEFAULT_BACKTEST_INPUTS } = await import('@tm/backtest');
    const base = { ...DEFAULT_BACKTEST_INPUTS, from: '2025-01-02', to: '2025-06-30' };
    expect(rerunInputs({ ...base, capitalSource: 'strategy' })).not.toHaveProperty(
      'initialCapital',
    );
    expect(
      rerunInputs({ ...base, initialCapital: '25000', capitalSource: 'override' }),
    ).toMatchObject({ from: '2025-01-02', to: '2025-06-30', initialCapital: '25000' });
  });
});

describe('earlyHourlyBarsNote (N848)', () => {
  const run = (interval: string, createdAt: string, status: 'completed' | 'failed' = 'completed') =>
    earlyHourlyBarsNote({ createdAt, status, inputs: { interval } });
  it('marks a finished hourly run made before the correction, and no other', () => {
    expect(run('1h', '2026-11-18T21:09:17.239Z')).toBe(EARLY_HOURLY_BARS_TEXT);
    expect(run('1h', '2026-12-28T15:00:00Z')).toBeNull();
    expect(run('5m', '2026-11-18T21:09:17.239Z')).toBeNull();
    expect(run('1d', '2026-11-18T21:09:17.239Z')).toBeNull();
    expect(run('1h', '2026-11-10T21:09:17.239Z', 'failed')).toBeNull();
  });
});

describe('ranOnText (N812)', () => {
  it('names the runner and the short commit', () => {
    expect(ranOnText({ ranOn: 'Mac Studio', ranCommit: '41fcca70abcdef12' })).toBe(
      'Ran on: Mac Studio, commit 41fcca70',
    );
  });
  it('says when the commit is not known', () => {
    expect(ranOnText({ ranOn: 'Railway staging worker', ranCommit: null })).toBe(
      'Ran on: Railway staging worker, commit not known',
    );
  });
  it('says not recorded for runs from before N812', () => {
    expect(ranOnText({ ranOn: null, ranCommit: null })).toBe('Ran on: not recorded');
  });
  it('names the engine and the runner when the Studio runs them from two checkouts (N820)', () => {
    expect(
      ranOnText({
        ranOn: 'Mac Studio',
        ranCommit: '9d62b6e42f7f6529',
        runnerCommit: '2a827e7aaaaaaaaa',
        storeVersion: '2',
        dataThrough: '2026-12-23',
      }),
    ).toBe(
      'Ran on: Mac Studio, engine 9d62b6e4 · runner 2a827e7a · market store version 2, data through Dec 23, 2026',
    );
    // One checkout, or a companion that does not say: one commit, as before.
    expect(
      ranOnText({ ranOn: 'Mac Studio', ranCommit: '9d62b6e42f7f', runnerCommit: '9d62b6e42f7f' }),
    ).toBe('Ran on: Mac Studio, commit 9d62b6e4');
    expect(ranOnText({ ranOn: 'Mac Studio', ranCommit: '9d62b6e42f7f', runnerCommit: null })).toBe(
      'Ran on: Mac Studio, commit 9d62b6e4',
    );
  });
});

describe('back tests on the Mac Studio (N817)', () => {
  it('a queued run says it waits for the Mac Studio, or that it is offline', () => {
    const queued = { status: 'queued' as const, queuePosition: 1, progress: null };
    expect(activeRunText({ ...queued, waitingFor: 'studio' })).toBe('Waiting for the Mac Studio');
    expect(activeRunText({ ...queued, waitingFor: 'studio_offline' })).toBe(
      'The Mac Studio is offline; this run waits until it is back',
    );
    // On Railway, and for a run the Studio cannot serve (N836), the queue words are unchanged.
    expect(activeRunText({ ...queued, waitingFor: null })).toBe(
      'Waiting for a worker — next in line',
    );
  });
  it('uses the same words agents read', () => {
    expect(WAITING_TEXT).toEqual(BACKTEST_WAITING_TEXT);
  });
  it('says why a run went to Railway while the setting is the Studio (N836)', () => {
    const run = { ranOn: 'Railway staging worker', ranCommit: '4151f0309c98' };
    expect(ranOnText({ ...run, claimedUnder: 'studio' })).toBe(
      "Ran on: Railway staging worker, commit 4151f030 · sent there because the Mac Studio's store doesn't have the data this run reads",
    );
    expect(ranOnText({ ...run, claimedUnder: 'railway' })).toBe(
      'Ran on: Railway staging worker, commit 4151f030',
    );
  });
  it('says what the store read for the run before it started (N836)', () => {
    expect(
      ranOnText({
        ranOn: 'Mac Studio',
        ranCommit: '4151f0309c98',
        claimedUnder: 'studio',
        storeVersion: '8',
        dataThrough: '2026-12-24',
        storeFetched: 'daily bars for 2026-12-24 (KO)',
      }),
    ).toMatch(/ · read for this run before it started: daily bars for 2026-12-24 \(KO\)$/);
  });
  it('names the market store a Studio run read', () => {
    expect(
      ranOnText({
        ranOn: 'Mac Studio',
        ranCommit: '41fcca70abcdef12',
        storeVersion: '12',
        dataThrough: '2026-12-23',
      }),
    ).toBe(
      'Ran on: Mac Studio, commit 41fcca70 · market store version 12, data through Dec 23, 2026',
    );
  });
  it("shows the Studio's last contact and commit in Settings", () => {
    const when = (iso: string) => iso.slice(0, 16);
    expect(
      studioContactText(
        {
          runsOn: 'studio',
          changedAt: null,
          studio: {
            name: 'Mac Studio',
            contactAt: '2026-12-24T14:05:00.000Z',
            version: '0.4.0',
            commit: '41fcca70deadbeef',
            online: false,
          },
        },
        when,
      ),
    ).toBe('Mac Studio: offline, last contact 2026-12-24T14:05, commit 41fcca70.');
    expect(studioContactText({ runsOn: 'railway', changedAt: null, studio: null }, when)).toBe(
      'Mac Studio: no computer is the ML host yet.',
    );
  });
});

describe('a Studio run waiting for its store update (N949)', () => {
  it('names what it waits for and how to not wait', () => {
    const text = activeRunText({
      status: 'running',
      queuePosition: null,
      progress: { stage: 'waiting_update', done: 0, total: 0, symbols: ['NEW'], at: '' },
    });
    expect(text).toMatch(/nightly data update to finish: its store does not hold NEW yet/);
    expect(text).toMatch(
      /cancel it if you would rather not wait, or run it again without that symbol/,
    );
  });
});
