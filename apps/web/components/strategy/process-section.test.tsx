import type { ProcessRunView, WheelRunSales } from '@tm/db';
import {
  addBlockLeg,
  changeBlockAction,
  newWheelDefinition,
  wheelAttribution,
  wheelCampaigns,
  WHEEL_CALL_LEG_ID,
  WHEEL_DEFAULTS,
  WHEEL_PUT_LEG_ID,
  type StrategyDefinition,
} from '@tm/domain';
import { writeFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// The lists keep saved layouts (N598); a static render has no server or address.
vi.mock('@/components/list/layout-actions', () => ({}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
}));
import { ProcessSection } from './process-section';
import { WheelSalesSection } from './wheel-sales-section';

/** The process run view (process brief v0.1 §6, ADR 0127 P3; N429, N430). */

const UNDERLYING = '00000000-0000-4000-8000-000000000001';
const ACCOUNT = '00000000-0000-4000-8000-000000000002';
const prefs = { timeZone: 'America/New_York', locale: 'en-US' };
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

const wheel = (units = 1) =>
  newWheelDefinition({ underlyingId: UNDERLYING, accountId: ACCOUNT, price: 730, units });

/** Block 1 buys a call + put set; Block 2 sells the shares. */
function setAndAsset(): StrategyDefinition {
  const bought = changeBlockAction(
    wheel(),
    WHEEL_PUT_LEG_ID,
    { kind: 'option', side: 'buy', right: 'call' },
    WHEEL_DEFAULTS.put,
  );
  const straddle = addBlockLeg(bought, WHEEL_PUT_LEG_ID, 'put', () => 'leg-2');
  return changeBlockAction(
    straddle,
    WHEEL_CALL_LEG_ID,
    { kind: 'asset', side: 'sell' },
    WHEEL_DEFAULTS.call,
  );
}

const run = (definition: StrategyDefinition, process: Omit<ProcessRunView, 'runtimeId'>) => ({
  runtimeId: 'r1',
  accountName: 'Options paper',
  accountMode: 'paper' as const,
  definition,
  process: { runtimeId: 'r1', ...process },
});

describe('the Process section (N429)', () => {
  it('a Wheel run on Block 2: Now on, the outcome that brought it, transitions and moves', () => {
    const def = wheel();
    const html = renderToStaticMarkup(
      <ProcessSection
        prefs={prefs}
        runs={[
          run(def, {
            tracks: [
              {
                unit: 1,
                blockId: WHEEL_CALL_LEG_ID,
                since: '2026-12-18T21:00:00.000Z',
                cause: { outcome: 'assigned', fromBlockId: WHEEL_PUT_LEG_ID },
                lots: 1,
              },
            ],
            endedReason: null,
            moves: [
              {
                seq: 0,
                decidedOn: '2026-12-18',
                unit: 1,
                fromBlockId: WHEEL_PUT_LEG_ID,
                toBlockId: WHEEL_CALL_LEG_ID,
                outcome: 'assigned',
                words:
                  'The put is assigned at Block 1 (Sell put), so the run moves to Block 2 (Sell call).',
              },
            ],
          }),
        ]}
      />,
    );
    if (process.env.PROCESS_SECTION_HTML) writeFileSync(process.env.PROCESS_SECTION_HTML, html);
    const t = text(html);
    expect(t).toContain('Process');
    expect(t).toContain('Now on: Block 2 — Sell call');
    expect(t).toContain('after the put was assigned at Block 1 (Sell put)');
    expect(t).toContain('Block 1 — Sell put');
    expect(t).toContain('When the put is assigned, go to Block 2 (Sell call).');
    expect(t).toContain('When the call is called away, go to Block 1 (Sell put).');
    expect(t).toContain('When the put expires worthless, repeat this block.');
    expect(t).toContain('Never sells a call below the shares’ average cost');
    expect(t).toContain('Dec 18, 2026');
    expect(t).toContain('so the run moves to Block 2 (Sell call)');
    // Only the current block is marked.
    expect(html.match(/aria-current="step"/g)).toHaveLength(1);
  });

  it('with U > 1 each unit has its own line (C1-A); a set waiting on a leg and an Asset remainder say so', () => {
    const base = setAndAsset();
    const def = { ...base, process: { units: 2, blocks: base.process?.blocks ?? [] } };
    const t = text(
      renderToStaticMarkup(
        <ProcessSection
          prefs={prefs}
          runs={[
            run(def, {
              tracks: [
                {
                  unit: 1,
                  blockId: WHEEL_PUT_LEG_ID,
                  since: '2026-12-01T15:00:00.000Z',
                  lots: 0,
                  open: { attempt: 1, slot: 0, topUp: ['leg-2'] },
                },
                {
                  unit: 2,
                  blockId: WHEEL_CALL_LEG_ID,
                  since: '2026-12-02T15:00:00.000Z',
                  cause: { outcome: 'expired', fromBlockId: WHEEL_PUT_LEG_ID },
                  lots: 1,
                  open: { attempt: 2, slot: 1, asset: { shares: 100, done: 40 } },
                },
              ],
              endedReason: null,
              moves: [],
            }),
          ]}
        />,
      ),
    );
    expect(t).toContain('Unit 1: Block 1, Buy call + put');
    expect(t).toContain('the put leg didn');
    expect(t).toContain('Unit 2: Block 2, Sell shares');
    expect(t).toContain('after the legs reached expiry at Block 1 (Buy call + put)');
    expect(t).toContain('holds 1 lot of 100 shares');
    expect(t).toContain('40 of 100 shares sold; the rest goes at the next decision');
    expect(t).toContain('2 legs, opened and closed together on one expiry');
    expect(t).toContain('When the legs are sold early');
    expect(t).toContain('When the shares are sold, repeat this block.');
    expect(t).toContain('Now on: unit 1');
    expect(t).toContain('No moves yet');
  });

  it('an ended run says why', () => {
    const t = text(
      renderToStaticMarkup(
        <ProcessSection
          prefs={prefs}
          runs={[
            run(wheel(), {
              tracks: [
                {
                  unit: 1,
                  blockId: WHEEL_CALL_LEG_ID,
                  since: '2026-12-18T21:00:00.000Z',
                  ended: true,
                  lots: 0,
                },
              ],
              endedReason: 'Every unit reached End.',
              moves: [],
            }),
          ]}
        />,
      ),
    );
    expect(t).toContain('The process ended: Every unit reached End.');
    expect(t).toContain('Ended at: Block 2 — Sell call');
  });
});

describe('the Sales table (N430)', () => {
  it('names each contract’s block, the long legs, and the Asset trades with their line', () => {
    const def = setAndAsset();
    const sales: WheelRunSales['sales'] = [
      {
        id: 's1',
        side: 'long',
        blockId: WHEEL_PUT_LEG_ID,
        right: 'call',
        words: 'SPY 735 call Jan 16, 2027',
        strike: '735',
        expiry: '2027-01-16',
        contracts: '1',
        premium: '-410.65',
        openedAt: '2026-12-01T15:00:00.000Z',
        status: 'sold',
        confirmation: 'none',
        closedAt: '2026-12-10T15:00:00.000Z',
        closeCost: '-520.00',
        shareBasis: null,
        sharePl: null,
        unit: 1,
        closeReason: null,
      },
    ];
    const assetTrades: WheelRunSales['assetTrades'] = [
      {
        intentId: 'i1',
        blockId: WHEEL_CALL_LEG_ID,
        attempt: 3,
        side: 'sell',
        shares: '100',
        price: '740',
        fee: '0.00',
        at: '2026-12-20T15:00:00.000Z',
        basis: '725.0000',
        pl: '1500.00',
      },
    ];
    const html = renderToStaticMarkup(
      <WheelSalesSection
        prefs={prefs}
        runs={[
          {
            runtimeId: 'r1',
            accountName: 'Options paper',
            accountMode: 'paper',
            definition: def,
            sales: {
              runtimeId: 'r1',
              sales,
              assetTrades,
              attribution: wheelAttribution(sales, '1500.00'),
              campaigns: wheelCampaigns(sales, assetTrades, 1),
              units: 1,
              last: {
                day: '2026-12-20',
                facts: 'SPY: 0 shares held',
                calls: 0,
                puts: 0,
                buys: 2,
                why: [],
              },
            },
          },
        ]}
      />,
    );
    if (process.env.PROCESS_SALES_HTML) writeFileSync(process.env.PROCESS_SALES_HTML, html);
    const t = text(html);
    expect(t).toContain('Sales');
    expect(t).not.toContain('Wheel sales');
    expect(t).toContain('Block 1 (Buy call + put)');
    expect(t).toContain('Bought SPY 735 call');
    expect(t).toContain('Long legs');
    expect(t).toContain('Asset trades');
    expect(t).toContain('Block 2 (Sell shares)');
    expect(t).toContain('Sold shares');
    expect(t).toContain('bought 2 contracts');
    expect(t).toContain('Sold early');
    expect(t).toContain('for $520.00');
  });

  it('a Wheel keeps its title', () => {
    const t = text(
      renderToStaticMarkup(
        <WheelSalesSection
          prefs={prefs}
          runs={[
            {
              runtimeId: 'r1',
              accountName: 'Options paper',
              accountMode: 'paper',
              definition: wheel(),
              sales: {
                runtimeId: 'r1',
                sales: [],
                assetTrades: [],
                attribution: wheelAttribution([]),
                campaigns: { campaigns: [], unsegmented: null },
                units: 1,
                last: null,
              },
            },
          ]}
        />,
      ),
    );
    expect(t).toContain('Wheel sales');
    expect(t).not.toContain('Asset trades');
    expect(t).not.toContain('Long legs');
  });
});

describe('Wheel campaigns in the Sales section (cycle-records brief v0.2 §4.4)', () => {
  it('shows F1 as one campaign whose total is the run’s Realised, with the buy-back’s reason', () => {
    const sales: WheelRunSales['sales'] = [
      {
        id: 'f1',
        side: 'short',
        blockId: WHEEL_PUT_LEG_ID,
        right: 'put',
        words: 'SPY 741 put, expiring Thu Dec 31',
        strike: '741',
        expiry: '2026-12-31',
        contracts: '1',
        premium: '1532.96',
        openedAt: '2026-12-01T15:00:53Z',
        status: 'bought_back',
        confirmation: 'none',
        closedAt: '2026-12-01T18:40:05Z',
        closeCost: '1435.04',
        shareBasis: null,
        sharePl: null,
        unit: null,
        // Written before close_intent_id was kept.
        closeReason: null,
      },
    ];
    const t = text(
      renderToStaticMarkup(
        <WheelSalesSection
          prefs={prefs}
          runs={[
            {
              runtimeId: 'r1',
              accountName: 'Options paper',
              accountMode: 'paper',
              definition: wheel(),
              sales: {
                runtimeId: 'r1',
                sales,
                assetTrades: [],
                attribution: wheelAttribution(sales),
                campaigns: wheelCampaigns(sales, [], 1),
                units: 1,
                last: null,
              },
            },
          ]}
        />,
      ),
    );
    expect(t).toContain('Campaign Started Ended Sales Credits kept Buy-backs Share leg Total');
    expect(t).toContain('Put bought back, no shares held');
    expect(t).toMatch(/\+\$1,532\.96 −\$1,435\.04 \$0\.00 \+\$97\.92/);
    expect(t).toContain('add up to Realised (+$97.92)');
    expect(t).toContain('Reason not recorded');
  });
});
