import type { ProcessTimelineRow } from '@tm/backtest';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PositionTimeline, positionWords } from './position-timeline';

/** The Positions section (ADR 0133, N451). */

const row = (
  seq: number,
  holdings: ProcessTimelineRow['after']['holdings'],
): ProcessTimelineRow => ({
  seq,
  on: '2024-04-05',
  kind: 'open',
  block: 'Block 1 (Sell put)',
  text: `Row ${seq}`,
  change: { label: 'SPY 500 put', symbol: 'SPY', qty: -1, price: '3', cashEffect: '300' },
  after: {
    cash: '100300',
    reserved: '50000',
    free: '50300',
    holdings,
    equity: '100000',
    exposure: '300',
  },
});

describe('the position timeline', () => {
  it('says the position in plain words', () => {
    expect(positionWords([])).toBe('Flat');
    expect(
      positionWords([
        { label: 'SPY shares', symbol: 'SPY', qty: 100, cost: '500', mark: '510', value: '51000' },
        {
          label: 'SPY 520 call, expiring Fri Apr 19',
          symbol: 'SPY240419C00520000',
          qty: -1,
          cost: '2',
          mark: '1.5',
          value: '-150',
        },
      ]),
    ).toBe('100 SPY shares · short 1 SPY 520 call, expiring Fri Apr 19');
  });

  it('shows 50 rows at first and offers the rest', () => {
    const rows = Array.from({ length: 60 }, (_, i) => row(i + 1, []));
    const html = renderToStaticMarkup(<PositionTimeline rows={rows} />);
    expect(html).toContain('Row 50');
    expect(html).not.toContain('Row 51');
    expect(html).toContain('Show more (10 more)');
    expect(html).toContain('Cash after ($)');
  });
});
