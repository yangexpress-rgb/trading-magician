import type { PositionLine, RetainedRun } from '@tm/db';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RetainedPositions } from './retained-positions';

/** Stopped runs that kept their holdings (N725, stopped-run holdings note v0.1). */

const prefs = { timeZone: 'America/New_York', locale: 'en-US' };
const put: PositionLine = {
  instrumentId: 'i-put',
  symbol: 'SPY261228P00710000',
  assetClass: 'option',
  short: 'SPY 710 put',
  words: 'SPY 710 put, expiring Dec 28 2026',
  quantity: '-1',
  multiplier: '100',
  option: { underlying: 'SPY', strike: '710', right: 'put', expiry: '2026-12-28' },
  coveringCalls: 0,
  averageCost: '11.1',
  mark: '16.76',
  markAt: '2026-12-14T20:20:00Z',
  markStale: false,
  unmarked: false,
  brokerPriced: false,
  marketValue: '-1676.00',
  unrealized: '-566.00',
  unrealizedPct: '-50.99',
  pctOfEquity: null,
};
const run = (lines: PositionLine[], closes: RetainedRun['closes'] = {}): RetainedRun => ({
  closes,
  runtimeId: 'r1',
  accountName: 'Alpaca paper ••••5899',
  accountMode: 'paper',
  startedAt: '2026-12-12T20:00:00Z',
  stoppedAt: '2026-12-14T19:58:55Z',
  positions: {
    runtimeId: 'r1',
    startingCapital: '100000.00',
    lines,
    cash: '101110.00',
    equity: '99434.00',
    pnl: '-566.00',
    unmarked: 0,
    brokerPriced: 0,
    asOf: '2026-12-14T20:20:00Z',
  },
});
const text = (runs: RetainedRun[], now = Date.parse('2026-12-14T20:30:00Z')) =>
  renderToStaticMarkup(<RetainedPositions runs={runs} strategyId="s1" prefs={prefs} now={now} />)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ');

describe('RetainedPositions (N725)', () => {
  it('shows a retained short put as stopped, retained and unmanaged', () => {
    const t = text([run([put])]);
    expect(t).toContain('Stopped — positions retained and unmanaged');
    expect(t).toContain('No exit, roll, expiry or assignment handling will run for them');
    expect(t).toContain('SPY 710 put, expiring Dec 28 2026');
    expect(t).toContain('Short 1');
    expect(t).toContain('Mon, Dec 28, 2026');
    expect(t).toContain('Sold at $11.10');
    expect(t).toContain('$16.76');
    expect(t).not.toContain('Past expiry');
  });

  it('says when a retained contract is past its expiry', () => {
    const t = text([run([put])], Date.parse('2026-12-29T15:00:00Z'));
    expect(t).toContain('Past expiry');
  });

  it('names a failed close with its reason and time, not "stopped without closing" (N827)', () => {
    const t = text([
      run([put], {
        'i-put': {
          intentId: 'o1',
          state: 'failed',
          reason: 'options market orders are only allowed during market hours',
          requestedAt: '2026-12-24T04:28:55Z',
          endedAt: '2026-12-24T04:29:02Z',
          heldForOpen: false,
        },
      }),
    ]);
    expect(t).not.toContain('stopped without closing');
    expect(t).toContain('A close was asked for');
    expect(t).toContain(
      'Your close failed Dec 23, 2026, 11:29 PM ET: options market orders are only allowed during market hours. It is still open.',
    );
  });

  it('says a close held for the open waits for the market (N827)', () => {
    const t = text([
      run([put], {
        'i-put': {
          intentId: 'o1',
          state: 'ready',
          reason: null,
          requestedAt: '2026-12-24T04:28:55Z',
          endedAt: null,
          heldForOpen: true,
        },
      }),
    ]);
    expect(t).toContain('waits for the market to open');
  });

  it('renders nothing when no stopped run kept anything', () => {
    expect(text([])).toBe('');
  });
});
