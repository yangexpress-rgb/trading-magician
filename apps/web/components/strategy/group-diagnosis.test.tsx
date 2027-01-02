import type { TraceTrade } from '@tm/backtest';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GroupDiagnosis } from './group-diagnosis';

/** Strategy Tune slice 1c (N998): the diagnosis under a traced group run. */

const trade = (cycle: number, year: string, r: number, vix: number): TraceTrade => ({
  cycle,
  symbol: `S${cycle}`,
  instrumentId: `id-${cycle}`,
  decided: `${year}-03-0${(cycle % 8) + 1}T21:00:00.000Z`,
  entry: `${year}-03-0${(cycle % 8) + 2}T14:30:00.000Z`,
  exit: `${year}-03-1${cycle % 8}T14:30:00.000Z`,
  sessions: 5,
  returnPct: r,
  spy: 0.2,
  shifts: {
    entry: [r + 1, r + 0.5, r + 0.2, r, r - 0.1, r - 0.2, null],
    exit: [r - 0.3, r - 0.2, r - 0.1, r, r + 0.1, r + 0.2, r + 0.3],
    spyEntry: [0.3, 0.3, 0.2, 0.2, 0.2, 0.1, null],
    spyExit: [0.1, 0.1, 0.2, 0.2, 0.2, 0.3, 0.3],
  },
  best: r + 2,
  worst: r - 2,
  after: [0.1, 0.5, 1],
  vix,
});
const trades = [
  ...[1, 2, 3, 4, 5, 6].map((c) => trade(c, '2020', 3, 30 + c)),
  ...[7, 8, 9].map((c) => trade(c, '2021', 1, 12 + c)),
];

const render = (year = 'all') =>
  renderToStaticMarkup(
    <GroupDiagnosis
      rows={[]}
      trades={trades}
      removals={[
        {
          check: 'rsi',
          netReturnPct: 4.5,
          maxDrawdownPct: 9.1,
          trades: 500,
          averageTradePct: 0.2,
          vsSpy: { differencePct: -0.1, t: -0.5, trades: 500 },
        },
        {
          check: 'any',
          netReturnPct: 0,
          maxDrawdownPct: 0,
          trades: 0,
          averageTradePct: null,
          vsSpy: null,
          skipped: 'It sits under "any of" or "not"',
        },
      ]}
      year={year}
      checkLabel={(id) => `check ${id}`}
      base={{ netReturnPct: 9.09, maxDrawdownPct: 5, trades: 341 }}
    />,
  );

describe('the diagnosis of a traced group run (slice 1c)', () => {
  it('shows the timing curves with earlier entries marked as not tradable', () => {
    const html = render();
    expect(html).toContain('data-testid="group-diagnosis"');
    expect(html).toContain('9 closed trades');
    expect(html).toContain('3 sessions earlier (not tradable');
    // Entry one session earlier: +0.20 against as traded, SPY 0.00 change.
    expect(html).toMatch(/timing-entry--1.*?\+0\.20%.*?\+0\.20%/s);
  });

  it('lists each comparison taken out, and the one it could not take out', () => {
    const html = render();
    expect(html).toContain('check rsi');
    expect(html).toContain('−0.50');
    expect(html).toContain('It sits under &quot;any of&quot; or &quot;not&quot;');
  });

  it('says where the result comes from, by year and VIX third, for the year picked', () => {
    const html = render();
    expect(html).toContain('>2020<');
    expect(html).toContain('>2021<');
    expect(html).toContain('VIX on the decision day, in thirds');
    const only2021 = render('2021');
    expect(only2021).toContain('3 closed trades in 2021');
    expect(only2021).not.toContain('>2020<');
  });
});
