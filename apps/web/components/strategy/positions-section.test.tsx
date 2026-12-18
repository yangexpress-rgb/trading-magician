import type { PositionLine, RunPositions } from '@tm/db';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PositionsSection } from './positions-section';

/** N786 (spec Dec 18 P2-7): an option's mark and its quote time on the Live tab. */

const prefs = { timeZone: 'America/New_York', locale: 'en-US' };

const putLine = (over: Partial<PositionLine>): PositionLine => ({
  instrumentId: 'i1',
  symbol: 'SPY261120P00600000',
  assetClass: 'option',
  short: 'SPY 600 put',
  words: 'SPY 600 put, expiring Nov 20 2026',
  quantity: '-1',
  multiplier: '100',
  option: { underlying: 'SPY', strike: '600', right: 'put', expiry: '2026-11-20' },
  coveringCalls: 0,
  averageCost: '2.0000',
  mark: '1.5',
  markAt: '2026-10-06T15:00:00.000Z',
  markStale: false,
  unmarked: false,
  brokerPriced: false,
  marketValue: '-150.00',
  unrealized: '50.00',
  unrealizedPct: '25.00',
  pctOfEquity: '-1.50',
  ...over,
});

const render = (line: PositionLine) => {
  const positions: RunPositions = {
    runtimeId: 'r1',
    startingCapital: '10000',
    lines: [line],
    cash: '10200',
    equity: '10050',
    pnl: '50',
    unmarked: 0,
    brokerPriced: 0,
    asOf: '2026-10-06T15:00:05.000Z',
  };
  return renderToStaticMarkup(
    <PositionsSection
      fixed
      prefs={prefs}
      runs={[
        {
          runtimeId: 'r1',
          accountName: 'Paper',
          accountMode: 'paper',
          status: 'running',
          positions,
        },
      ]}
    />,
  );
};

describe('Positions: option marks (N786)', () => {
  it('shows the mark and says it is the bid/ask mid at the quote time', () => {
    const html = render(putLine({}));
    expect(html).toContain('$1.50');
    expect(html).toContain('data-testid="option-mark-time"');
    expect(html).toMatch(/bid\/ask mid, quoted Oct 6/);
  });
  it('flags an option quote older than the stale-data limit', () => {
    const html = render(putLine({ markStale: true }));
    expect(html).not.toContain('option-mark-time');
    expect(html).toMatch(/quote from[\s\S]*Oct 6[\s\S]*older than 60 seconds/);
  });
  it('leaves stock lines as they were', () => {
    const html = render(putLine({ option: null, assetClass: 'stock', symbol: 'SPY' }));
    expect(html).not.toContain('option-mark-time');
  });
});
