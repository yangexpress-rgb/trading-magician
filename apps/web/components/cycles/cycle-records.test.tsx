import type { DisplayPreferences } from '@tm/domain';
import type { PerformanceTradeDto } from '@tm/contracts';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/components/list/layout-actions', () => ({}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
}));
import { TickerPopupContext } from '@/components/ticker/ticker';
import { CycleCards, cycleColumns } from './cycle-records';

/** Execution › Cycles links (N674): Number to the execution page, Asset to the ticker pop-up. */

const prefs = { timeZone: 'America/New_York', locale: 'en-US' } as unknown as DisplayPreferences;
const leg = (symbol: string): PerformanceTradeDto['legs'][number] => ({
  legLabel: 'Buy',
  accountId: 'a',
  accountName: 'Paper',
  instrumentId: 'i',
  symbol,
  side: 'long',
  opened: '5',
  closed: '0',
  averageOpen: '91.36',
  averageClose: null,
  cost: '456.80',
  proceeds: null,
  gross: null,
  fees: null,
  net: null,
});
const trade = (over: Partial<PerformanceTradeDto> = {}): PerformanceTradeDto => ({
  cycleId: 'c1',
  seq: 5,
  strategyId: 'strat-1',
  strategyName: 'Earnings breakout',
  strategyNumber: 'S00039-SD',
  versionNo: 1,
  runtimeId: 'r1',
  runStartedAt: '2026-12-01T14:30:00Z',
  mode: 'paper',
  openedAt: '2026-12-07T14:32:44Z',
  closedAt: null,
  machine: false,
  gross: null,
  fees: null,
  net: null,
  capital: '456.80',
  returnPct: null,
  daysHeld: 3,
  ending: null,
  option: null,
  campaigns: null,
  now: null,
  legs: [leg('COIN')],
  ...over,
});

const columns = cycleColumns({ showStrategy: true, showRun: false, prefs, onDetails: () => {} });
const cell = (id: string, t: PerformanceTradeDto) => {
  const c = columns.find((x) => x.id === id);
  if (!c) throw new Error(id);
  return renderToStaticMarkup(
    <TickerPopupContext.Provider value={() => {}}>
      {c.cell(t) as ReactNode}
    </TickerPopupContext.Provider>,
  );
};

describe('Execution › Cycles links (N674)', () => {
  it('links the strategy number to its execution page', () => {
    const html = cell('number', trade());
    expect(html).toContain('href="/execution/strategy/strat-1"');
    expect(html).toContain('S00039-SD');
    expect(cell('number', trade({ strategyNumber: null }))).not.toContain('href');
  });

  it('opens the ticker pop-up from each asset, and an option cycle from its underlying', () => {
    expect(cell('asset', trade())).toContain('data-ticker="COIN"');
    const both = cell('asset', trade({ legs: [leg('AAPL'), leg('MSFT')] }));
    expect(both).toContain('data-ticker="AAPL"');
    expect(both).toContain('data-ticker="MSFT"');
    const option = trade({
      legs: [leg('XLF260109P00050000')],
      option: {
        underlying: 'XLF',
        structure: 'Cash-secured put',
        dteAtEntry: 31,
      } as PerformanceTradeDto['option'],
    });
    const html = cell('asset', option);
    expect(html).toContain('data-ticker="XLF"');
    expect(html).toContain('Cash-secured put · 31 DTE');
  });
});

describe('Cycles as cards on phones (N682)', () => {
  const cards = (trades: PerformanceTradeDto[]) =>
    renderToStaticMarkup(
      <TickerPopupContext.Provider value={() => {}}>
        <CycleCards
          label="Cycles"
          trades={trades}
          prefs={prefs}
          showStrategy
          onDetails={() => {}}
        />
      </TickerPopupContext.Provider>,
    );

  it('shows one card per cycle with its asset, strategy, entry and Details', () => {
    const html = cards([
      trade(),
      trade({ cycleId: 'c2', seq: 4, closedAt: '2026-12-08T20:00:00Z', net: '12.50' }),
    ]);
    expect(html).toContain('aria-label="Cycles"');
    expect(html.match(/<li /g)).toHaveLength(2);
    expect(html).toContain('data-ticker="COIN"');
    expect(html).toContain('href="/execution/strategy/strat-1"');
    expect(html).toContain('Running');
    expect(html).toContain('Closed');
    expect(html).toContain('Exit');
    expect(html).toContain('Details');
    expect(html).not.toContain('<table');
  });

  it('says so when no cycle is left', () => {
    expect(cards([])).toContain('No cycle matches these filters.');
  });
});
