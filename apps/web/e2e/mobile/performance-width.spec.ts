import { expect } from '@playwright/test';
import type {
  AccountHoldingRowDto,
  AccountMonitorCardDto,
  AccountMonitorDto,
  PerformanceTradeDto,
} from '@tm/contracts';
import { signUpAndVerify, test, uniqueEmail } from '../fixtures';
import { expectNoSidewaysScroll } from './no-sideways-scroll';
import { startHolder } from './seed';

/**
 * Performance fits a phone with a full broker account (N698, Yong 2026-12-10):
 * six-figure balances, gains, many holdings, fees and cycles with long names.
 * The account and cycle reads are stood in for, so the check doesn't wait on a
 * broker; what is checked is the layout. Before N698 an open options cycle's
 * price ladder made the page 512 px wide at 390.
 */

const LONG = 'Earnings breakout on the S&P 500 with a trailing stop and a very long name';

const holding = (i: number): AccountHoldingRowDto => ({
  instrumentId: null,
  symbol: ['SQQQ', 'QQQ', 'ORCL', 'MCHP', 'NVDA', 'BRK.B', 'GOOGL'][i % 7]!,
  words: 'Long 433 @ $48.6029',
  assetClass: 'equity',
  quantity: '433',
  brokerQuantity: '433',
  appQuantity: i % 3 === 0 ? '430' : '433',
  averageCost: '44.1092',
  price: '48.6029',
  priceAt: '2026-12-10T20:59:00Z',
  value: '121045.06',
  unrealized: '-11945.79',
  unrealizedPct: '-10.19',
  pctOfEquity: '120.30',
  differs: i % 3 === 0,
});

const set = (orders: number, total: string) => ({ orders, total, byStrategy: [] });

const card = (accountId: string, nickname: string): AccountMonitorCardDto => ({
  accountId,
  nickname,
  maskedExternalId: '••••4BD4',
  mode: 'paper',
  halt: null,
  maxExposure: null,
  holdings: {
    source: 'broker',
    asOf: '2026-12-10T20:59:00Z',
    equity: '1103922.48',
    cash: '-164831.26',
    long: '1239090.31',
    short: '-29336.57',
    cashPct: '-14.93',
    longPct: '112.24',
    shortPct: '-2.66',
    rows: Array.from({ length: 12 }, (_, i) => holding(i)),
    differences: 4,
    unpriced: 1,
  },
  broker: {
    cash: '-164831.26',
    equity: '1103922.48',
    buyingPower: '2150000.00',
    optionsBuyingPower: '1207844.96',
    regtBuyingPower: '1000000.00',
    longMarketValue: '1239090.31',
    shortMarketValue: '-29336.57',
    initialMargin: '619545.16',
    maintenanceMargin: '371727.09',
    lastEquity: '1101976.69',
    asOf: '2026-12-10T20:59:00Z',
  },
  exposure: { multiple: '2.70', level: 'warn' },
  staged: {
    readyOpening: set(60, '209621.92'),
    workingOpening: set(3, '12000.00'),
    closing: set(4, '49257.77'),
    scheduled: 2,
    untracked: null,
  },
  coverage: {
    verdict: 'short',
    headroom: '-59621.92',
    optionsHeadroom: '-1621.92',
    shortBy: '59621.92',
    readyOptionsReserve: '10000.00',
    tail: [],
  },
  books: { runs: [], total: '0.00', ratio: null },
  reservations: { items: [], total: '73200.00', cashAfter: '27668.65' },
  reconciliation: null,
  fees: { fees: [], charged: '0.00', outside: '0.00', caughtUp: '0.00', total: '0.00', byRun: [] },
  appCash: null,
  adjustments: [],
  gain: {
    total: { amount: '-103922.48', pct: '-10.39' },
    today: { amount: '-1945.79', pct: '-0.18' },
  } as AccountMonitorCardDto['gain'],
  alerts: [],
});

const trade = (seq: number, open: boolean): PerformanceTradeDto =>
  ({
    cycleId: `c${seq}`,
    seq,
    strategyId: 's1',
    strategyName: LONG,
    strategyNumber: 'S00144-SD',
    versionNo: 3,
    runtimeId: 'r1',
    runStartedAt: '2026-12-01T14:30:00Z',
    mode: 'paper',
    openedAt: `2026-12-0${(seq % 9) + 1}T14:35:12Z`,
    closedAt: open ? null : `2026-12-0${(seq % 9) + 1}T20:55:41Z`,
    machine: false,
    gross: open ? null : '-12345.67',
    fees: open ? null : '12.34',
    net: open ? null : '-12358.01',
    capital: '121045.06',
    returnPct: open ? null : '-10.21',
    daysHeld: 3,
    ending: open
      ? null
      : { code: 'trailing_stop', label: 'Trailing stop (whole strategy)', detail: null },
    option: null,
    campaigns: null,
    now: open
      ? {
          source: 'positions',
          at: '2026-12-10T20:59:00Z',
          stale: false,
          price: '48.6029',
          value: '121045.06',
          openPnl: '-11945.79',
          realised: null,
          net: '-11945.79',
          returnPct: '-10.19',
          returnBasis: 'position_gain',
          note: null,
          // An options ladder, the longest line a cycle card has.
          ladder:
            seq % 4 === 1
              ? {
                  underlying: {
                    symbol: 'SPYM',
                    price: 671.23,
                    at: '2026-12-10T20:59:00Z',
                    basis: 'last',
                  },
                  strikes: [
                    { label: '650P', strike: '650', distancePct: '-3.16' },
                    { label: '645P', strike: '645', distancePct: '-3.91' },
                    { label: '700C', strike: '700', distancePct: '4.29' },
                    { label: '705C', strike: '705', distancePct: '5.03' },
                  ],
                  strikeRole: 'strike',
                  breakevenLow: '648.35',
                  breakevenHigh: '701.65',
                  cushionPct: null,
                  cushionKind: null,
                }
              : null,
        }
      : null,
    legs: [
      {
        legLabel: 'Long SQQQ',
        accountId: 'acc-1',
        accountName: 'Alpaca paper',
        instrumentId: 'i1',
        symbol: 'SQQQ',
        side: 'long',
        opened: '2490',
        closed: open ? '0' : '2490',
        averageOpen: '48.6029',
        averageClose: open ? null : '44.1092',
        cost: '121045.06',
        proceeds: open ? null : '109832.91',
        gross: open ? null : '-11212.15',
        fees: open ? null : '12.34',
        net: open ? null : '-11224.49',
      },
    ],
  }) as unknown as PerformanceTradeDto;

test('Performance fits a phone with a full broker account', async ({ page, baseURL }) => {
  test.setTimeout(240_000);
  await signUpAndVerify(page, uniqueEmail('phone-perf-width'));
  // A run that has traded, so Results has figures to lay out.
  await startHolder(page, baseURL!, LONG);
  await expect
    .poll(
      async () =>
        (await (await page.request.get('/api/v1/positions')).json()).positions.length as number,
      { timeout: 90_000 },
    )
    .toBe(1);
  const accounts: AccountMonitorDto = {
    cards: [card('acc-1', 'Alpaca paper'), card('acc-2', 'Options account with a long nickname')],
    builtIn: [],
  } as unknown as AccountMonitorDto;
  await page.route('**/api/v1/performance/accounts*', (r) => r.fulfill({ json: accounts }));
  await page.route('**/api/v1/performance/trades*', (r) =>
    r.fulfill({
      json: {
        currency: 'USD',
        trades: Array.from({ length: 8 }, (_, i) => trade(i + 1, i % 2 === 0)),
      },
    }),
  );

  for (const path of ['/performance', '/performance/accounts']) {
    for (const size of [
      { width: 390, height: 844 },
      { width: 375, height: 667 },
    ]) {
      await page.setViewportSize(size);
      await page.goto(path);
      await expect(page.getByRole('main')).toContainText(
        path === '/performance'
          ? 'Contribution by strategy'
          : 'Options account with a long nickname',
        { timeout: 30_000 },
      );
      await page.waitForLoadState('networkidle');
      // Open everything that folds, so what is inside is measured too.
      await page
        .locator('main')
        .evaluate((m) => m.querySelectorAll('details').forEach((d) => (d.open = true)));
      await expectNoSidewaysScroll(page, { label: `${path} at ${size.width}` });
    }
  }
});
