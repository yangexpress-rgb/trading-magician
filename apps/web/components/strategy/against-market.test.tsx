import type { MarketComparison, MarketFigures } from '@tm/backtest';
import type { BacktestRunDto } from '@tm/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { spyLine } from '@/lib/backtest-text';
import { AgainstMarket, waitsForMarket } from './against-market';

const figures = (over: Partial<MarketFigures> = {}): MarketFigures => ({
  trades: 113,
  months: 40,
  averageReturnPct: 2.4,
  tooFew: false,
  against: [
    {
      benchmark: 'own',
      sameDaysPct: 2.5,
      differencePct: -0.1,
      differenceT: -5.2,
      allWindowsPct: 0.4,
      timingPct: 2.1,
      timingT: 2.3,
    },
    {
      benchmark: 'SPY',
      sameDaysPct: 0.9,
      differencePct: 1.5,
      differenceT: 1.6,
      allWindowsPct: 0.3,
      timingPct: 0.6,
      timingT: 1.1,
    },
  ],
  ...over,
});
const comparison: MarketComparison = {
  version: 1,
  versionAt: '2026-12-15T14:47:00Z',
  perTrade: [
    {
      key: 'all',
      all: figures(),
      before: figures({ trades: 111 }),
      after: figures({ trades: 2, months: 1, tooFew: true }),
    },
  ],
  leveraged: ['TQQQ'],
  timingOnly: [],
  leftOut: 0,
  window: {
    from: '2021-12-27',
    to: '2026-12-23',
    strategy: { netReturnPct: 7.25, maxDrawdownPct: 3.1 },
    spy: { netReturnPct: 60, maxDrawdownPct: 25 },
    spyAtExposure: { exposurePct: 2, netReturnPct: 1.1, maxDrawdownPct: 0.5 },
    line: [
      ['2024-01-02', 100],
      ['2024-01-04', 104],
    ],
  },
};
const render = (over: Partial<BacktestRunDto>) =>
  renderToStaticMarkup(
    <AgainstMarket
      run={{ status: 'completed', finishedAt: '2026-01-01T00:00:00Z', ...over } as BacktestRunDto}
    />,
  );

/** N883: the run against the market, with the owner's four additions. */
describe('AgainstMarket', () => {
  it('leads with the same ETF, marks leverage, splits at the version and warns', () => {
    const html = render({ vsMarket: comparison });
    expect(html).toContain('111 of 113 trades were entered before this version was saved');
    expect(html).toContain('Holding the same ETF over the same days leaves −0.10% a trade');
    expect(html.indexOf('Trades less TQQQ')).toBeGreaterThan(0);
    expect(html.indexOf('Trades less TQQQ')).toBeLessThan(
      html.indexOf('Trades less SPY, including leverage'),
    );
    expect(html).toContain('out of sample');
    expect(html).toContain('too few trades');
    expect(html).toContain('SPY at this strategy’s average exposure (2.00%)');
  });

  it('shows the edge sheet: year by year, the five best trades, per point of drawdown, 2016–2021 (N982)', () => {
    const html = render({
      vsMarket: {
        ...comparison,
        edge: {
          years: [
            { year: '2021', trades: 9, averageReturnPct: 2, differencePct: 1.5 },
            { year: '2022', trades: 4, averageReturnPct: -0.5, differencePct: -1 },
          ],
          bestFivePct: 17,
          allTradesPct: 16,
          bestFiveSharePct: 106.3,
          returnPerDrawdown: 2.34,
          spyReturnPerDrawdown: 2.4,
          early: figures({ trades: 9, tooFew: true }),
        },
      },
    });
    expect(html).toContain('The edge, year by year');
    expect(html).toContain('>2022<');
    expect(html).toContain('106.3% of the total');
    expect(html).toContain('Return per point of drawdown: 2.34; SPY bought and held, 2.40');
    expect(html).toContain('not confirmed as unseen');
    expect(html).toContain('(too few trades for a t value)');
    expect(render({ vsMarket: comparison })).not.toContain('The edge, year by year');
  });

  it('says why there is nothing to show', () => {
    expect(render({ vsMarket: null })).toContain('Not computed for this run');
    const now = new Date().toISOString();
    expect(render({ vsMarket: null, finishedAt: now })).toContain('Being worked out');
    expect(waitsForMarket({ status: 'completed', vsMarket: comparison, finishedAt: now })).toBe(
      false,
    );
    expect(
      render({ vsMarket: { ...comparison, perTrade: null, noPerTrade: 'options' } }),
    ).toContain('compared over the whole window only');
  });

  it('gives the chart SPY’s value on each point’s day, or the last before it', () => {
    const at = (d: string) => `${d}T21:00:00Z`;
    expect(spyLine(comparison, ['2024-01-02', '2024-01-03', '2024-01-04'].map(at))).toEqual([
      100, 100, 104,
    ]);
    expect(spyLine(null, [])).toBeNull();
  });
});
