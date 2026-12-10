import type { PositionLine } from '@tm/db';
import { cycleTimelines, openingOrderBySymbol, sentOrders } from '@tm/domain';
import { S00085_CYCLE, S00085_DEC7 } from '@tm/domain/trade-timeline-fixtures';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { heldSets } from '@/lib/options-execution';
import { BrokerOrders, SetPositions, TradeSummary, TradeTimelines } from './options-execution';

/**
 * Options execution clarity brief v0.1 §7 against its §5 fixture: S00085-ED
 * on Mon Dec 7 2026, as staging stored it.
 */

const prefs = { timeZone: 'America/New_York', locale: 'en-US' };
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;|&rsquo;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

const structures = new Map([[S00085_CYCLE, 'Put credit spread']]);
const orders = sentOrders(S00085_DEC7, structures);
const line = (symbol: string, strike: string, quantity: string, cost: string): PositionLine => ({
  instrumentId: symbol,
  symbol,
  assetClass: 'option',
  short: `EEM ${strike} put`,
  words: `EEM ${strike} put, expiring Fri Jan 8`,
  quantity,
  multiplier: '100',
  option: { underlying: 'EEM', strike, right: 'put', expiry: '2027-01-08' },
  coveringCalls: 0,
  averageCost: cost,
  mark: null,
  markAt: null,
  markStale: false,
  unmarked: true,
  brokerPriced: false,
  marketValue: null,
  unrealized: null,
  unrealizedPct: null,
  pctOfEquity: null,
});
const sets = heldSets({
  lines: [
    line('EEM270108P00055000', '55', '1', '1.28'),
    line('EEM270108P00058000', '58', '-1', '1.99'),
  ],
  orders,
  openedBy: openingOrderBySymbol(S00085_DEC7),
  pricing: new Map([['tm1-cd51df6c', { maxLoss: '196.00', net: '-1.04', width: '3' }]]),
  today: '2026-12-07',
});
const run = {
  runtimeId: '228395c2',
  accountName: 'Alpaca paper ••••5899',
  accountMode: 'paper' as const,
  status: 'running' as const,
  sets,
  closesOn: ['profit target 50%'],
  nextDecision: '2026-12-08T15:00:00.000Z',
  cash: '10071.00',
  equity: '10071.00',
  pnl: '71.00',
  unmarked: 2,
  brokerPriced: 0,
  lastDecision: null,
};

describe('a set priced from the broker report, as Execution › Positions reads it (Yong, Dec 7)', () => {
  // Execution › Positions at 12:40 PM: 58 put $2.44 (−$244, gain −$45), 55 put $0.91 ($91, gain −$37).
  const priced = (l: PositionLine, mark: string, value: string, gain: string): PositionLine => ({
    ...l,
    mark,
    markAt: '2026-12-07T17:40:00.000Z',
    unmarked: false,
    brokerPriced: true,
    marketValue: value,
    unrealized: gain,
  });
  const pricedSets = heldSets({
    lines: [
      priced(line('EEM270108P00055000', '55', '1', '1.28'), '0.91', '91.00', '-37.00'),
      priced(line('EEM270108P00058000', '58', '-1', '1.99'), '2.44', '-244.00', '-45.00'),
    ],
    orders,
    openedBy: openingOrderBySymbol(S00085_DEC7),
    pricing: new Map([['tm1-cd51df6c', { maxLoss: '196.00', net: '-1.04', width: '3' }]]),
    today: '2026-12-07',
  });
  const pricedRun = {
    ...run,
    sets: pricedSets,
    equity: '9918.00',
    pnl: '-82.00',
    unmarked: 0,
    brokerPriced: 2,
  };

  it('sums the legs into the set: value −$153, open P/L −$82, $1.53 debit to close', () => {
    expect(pricedSets[0]).toMatchObject({
      currentValue: '-153.00',
      openPl: '-82.00',
      closeNet: { amount: '1.53', kind: 'debit' },
      brokerPriced: true,
    });
    const t = text(renderToStaticMarkup(<TradeSummary runs={[pricedRun]} prefs={prefs} />));
    expect(t).toContain(
      "Current value −$153.00 (closing it would take a $1.53 debit); open P/L −$82.00, at the broker's prices from Mon, Dec 7, 12:40 PM ET.",
    );
    expect(t).toContain("options at the broker's last prices");
    const p = text(renderToStaticMarkup(<SetPositions runs={[pricedRun]} prefs={prefs} />));
    expect(p).toContain('Last price $2.44 · −$244.00');
    expect(p).toContain('debit $1.53 to close');
    expect(p).not.toContain('Not priced');
  });
});

describe('S00085-ED Dec 7 in the new structure (§5, §7)', () => {
  it('summary: the set, its credit, what closes it and the next decision', () => {
    const t = text(renderToStaticMarkup(<TradeSummary runs={[run]} prefs={prefs} />));
    expect(t).toContain(
      'Short 1 EEM 58/55 put credit spread, exp Fri, Jan 8, 2027 (32 DTE) — sold for a $0.71 credit (+$71.00)',
    );
    expect(t).toContain('Current value: not priced');
    // Yong's decision A: max loss after the fill, (3.00 − 0.71) × 100, not the $196 at pricing.
    expect(t).toContain('Max loss $229.00.');
    expect(t).not.toContain('196');
    expect(t).toContain('Closes on: profit target 50% · expiry.');
    expect(t).toContain('Next decision: Tue, Dec 8, 10:00 AM');
  });

  it('positions: one set row with its two legs nested, Held, never Open', () => {
    const html = renderToStaticMarkup(<SetPositions runs={[run]} prefs={prefs} />);
    const t = text(html);
    expect(sets).toHaveLength(1);
    expect(sets[0]?.legs.map((l) => `${l.side} ${l.words}`)).toEqual([
      'Short EEM 58 put, expiring Fri Jan 8',
      'Long EEM 55 put, expiring Fri Jan 8',
    ]);
    expect(t).toContain('Put credit spread EEM 58/55 · exp Fri, Jan 8, 2027 · 32 DTE');
    expect(t).toContain('Entry credit $0.71');
    expect(t).toContain('$71.00 / $229.00');
    expect(t).not.toMatch(/\bOpen\b(?! P\/L)/);
  });

  it('timeline: the five events in order, refusal and deferral in plain words', () => {
    const cycles = cycleTimelines(S00085_DEC7, structures).map((timeline) => ({
      timeline,
      seq: 1,
      openedAt: '2026-11-30T15:00:00.000Z',
      entered: true,
      closedAt: null,
      net: null,
    }));
    const t = text(renderToStaticMarkup(<TradeTimelines cycles={cycles} prefs={prefs} />));
    const order = [
      "10:00:11 AM ET — Decision deferred: The app's options request budget had no room this minute",
      "10:01:14 AM ET — Refused before placing: The order for the EEM 57 put, expiring Fri Jan 8 wasn't sent because its spread was 152.9% of the mid (the limit is 30%). Quote $0.48 bid / $3.60 ask, 2s old. Nothing was sent to the broker.",
      '10:30:07 AM ET — Retry: The picker moved to the 58 strike',
      'Set priced at the mids: net credit $1.04; floor $0.60.',
      '10:30:08 AM ET — Placed at $1.04 credit as one 2-leg order.',
      '10:31:40 AM ET — Stepped to $0.93 credit (step 1 of 4).',
      '10:33:12 AM ET — Stepped to $0.82 credit (step 2 of 4).',
      '10:34:46 AM ET — Stepped to $0.71 credit (step 3 of 4).',
      '10:34:46 AM ET — Filled: sold 1 EEM 58 put, expiring Fri Jan 8 @ $1.99, bought 1 EEM 55 put, expiring Fri Jan 8 @ $1.28; net credit $0.71 (+$71.00).',
    ];
    let from = 0;
    for (const piece of order) {
      const at = t.indexOf(piece, from);
      expect(at, piece).toBeGreaterThanOrEqual(0);
      from = at;
    }
    expect(t).toContain('Cycle 1 Running');
  });

  it('a cycle whose entry never filled still tells its day (Yong, Dec 7: S00108-ED)', () => {
    const t = text(
      renderToStaticMarkup(
        <TradeTimelines
          cycles={cycleTimelines(S00085_DEC7, structures).map((timeline) => ({
            timeline,
            seq: 1,
            openedAt: '2026-12-07T15:00:00.000Z',
            entered: false,
            closedAt: null,
            net: null,
          }))}
          prefs={prefs}
        />,
      ),
    );
    expect(t).toContain('Cycle 1 Not entered nothing filled; first decided Mon, Dec 7, 10:00 AM');
    expect(t).toContain('Decision deferred');
  });

  it('orders: exactly one combo, Filled, with its net path; no refusals', () => {
    const t = text(
      renderToStaticMarkup(<BrokerOrders orders={orders} strategyId="s" prefs={prefs} />),
    );
    expect(orders).toHaveLength(1);
    expect(t).toContain('Opening: Put credit spread');
    expect(t).toContain('$1.04 → $0.93 → $0.82 → $0.71 credit');
    expect(t).toContain('Filled');
    expect(t).not.toContain('Rejected');
    expect(t).not.toContain('57 put');
  });
});
