import type { PerformanceTradeDto } from '@tm/contracts';
import type { CycleNow, DisplayPreferences } from '@tm/domain';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/components/list/layout-actions', () => ({}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
}));
import { cycleColumns } from './cycle-records';

/** The Cycles list's live figures for open cycles (N675, brief §2A–C). */

const prefs: DisplayPreferences = {
  timeZone: 'America/New_York',
  locale: 'en-US',
} as DisplayPreferences;
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const leg = (
  label: string,
  side: 'long' | 'short',
  price: string,
  closed = '0',
  close: string | null = null,
) => ({
  legLabel: label,
  accountId: 'a',
  accountName: 'Alpaca paper ••••5899',
  instrumentId: label,
  symbol: label,
  side,
  opened: '1',
  closed,
  averageOpen: price,
  averageClose: close,
  cost: (Number(price) * 100).toFixed(2),
  proceeds: close ? (Number(close) * 100).toFixed(2) : null,
  gross: null,
  fees: null,
  net: null,
});

const base = {
  seq: 1,
  strategyId: 's',
  strategyName: 'Iron condor (Model 3)',
  strategyNumber: 'S00102-SD',
  versionNo: 1,
  runtimeId: 'r',
  runStartedAt: '2026-12-08T14:30:00Z',
  mode: 'paper' as const,
  openedAt: '2026-12-08T15:00:00Z',
  machine: false,
  gross: null,
  fees: null,
  net: null,
  capital: '1070.00',
  returnPct: null,
  daysHeld: 2,
  ending: null,
  campaigns: null,
};

const condorNow: CycleNow = {
  source: 'exit_check',
  at: '2026-12-09T20:45:42.740Z',
  stale: false,
  price: '-2.14',
  value: '-214.00',
  openPnl: '18.00',
  realised: null,
  net: '18.00',
  returnPct: '7.8',
  returnBasis: 'credit_captured',
  note: null,
  ladder: {
    underlying: { symbol: 'SPY', price: 680.12, at: '2026-12-09T21:00:00Z', basis: 'close' },
    strikes: [
      { label: '670P', strike: '670.00', distancePct: '1.51' },
      { label: '758C', strike: '758.00', distancePct: '-10.27' },
    ],
    strikeRole: 'strike',
    breakevenLow: '667.68',
    breakevenHigh: '760.32',
    cushionPct: null,
    cushionKind: null,
  },
};

const condorStory: NonNullable<PerformanceTradeDto['option']> = {
  underlying: 'SPY',
  structure: 'Iron condor',
  dteAtEntry: 31,
  kind: 'credit',
  entryNet: '232.00',
  exitNet: null,
  maxLoss: '1768.00',
  maxLossBasis: 'order_time',
  cashSetAside: null,
  underlyingAtEntry: null,
  underlyingAtExit: null,
  underlyingMovePct: null,
  ivPercentileAtEntry: null,
};

const condor: PerformanceTradeDto = {
  ...base,
  cycleId: 'c-condor',
  closedAt: null,
  option: condorStory,
  now: condorNow,
  legs: [
    leg('Buy call', 'long', '1.37'),
    leg('Buy put', 'long', '2.82'),
    leg('Sell call', 'short', '2.31'),
    leg('Sell put', 'short', '4.2'),
  ],
};

const closedCsp: PerformanceTradeDto = {
  ...base,
  cycleId: 'c-closed',
  strategyNumber: 'S00075-ED',
  closedAt: '2026-11-30T20:00:00Z',
  net: '97.92',
  gross: '98.00',
  fees: '0.08',
  returnPct: '6.39',
  option: { ...condorStory, structure: 'Cash-secured put', entryNet: '1533.00' },
  now: null,
  legs: [{ ...leg('Sell put', 'short', '15.33', '1', '14.35'), net: '97.92' }],
};

const cols = cycleColumns({ showStrategy: true, showRun: true, prefs, onDetails: () => {} });
const cell = (id: string, t: PerformanceTradeDto) => {
  const c = cols.find((x) => x.id === id);
  if (!c) throw new Error(`no column ${id}`);
  return text(renderToStaticMarkup(<>{c.cell(t)}</>));
};

describe('Cycles list live figures (N675)', () => {
  it('Now sits right after Entry price', () => {
    const ids = cols.map((c) => c.id);
    expect(ids[ids.indexOf('entryPrice') + 1]).toBe('now');
  });

  it('an open condor: NOW from its exit check with time and basis, RETURN captured, NET open', () => {
    expect(cell('now', condor)).toBe('−2.14 debit at the touch · exit check Dec 9, 3:45 PM ET');
    expect(cell('return', condor)).toBe('+7.80% of the credit captured so far');
    expect(cell('net', condor)).toBe('+$18.00 · open');
  });

  it('a cycle that already banked a sale names the realised part inside its open total', () => {
    const t = { ...condor, now: { ...condorNow, realised: '98.00', net: '116.00' } };
    expect(cell('net', t)).toBe('+$116.00 · open (incl. +$98.00 realized)');
  });

  it('the ladder line in its fixed order, with the underlying stamp, in Evaluation (N678)', () => {
    const ids = cols.map((c) => c.id);
    expect(ids[ids.indexOf('asset') + 1]).toBe('evaluation');
    expect(cell('evaluation', condor)).toContain(
      'Underlying 680.12 · Strikes 670P / 758C · Breakeven 667.68–760.32',
    );
    expect(cell('evaluation', condor)).toContain('Prices as of SPY official close Dec 9, 4:00 PM');
    expect(cell('asset', condor)).not.toContain('Underlying');
  });

  it('a closed cycle renders as before: no NOW, no ladder, realised figures', () => {
    expect(cell('now', closedCsp)).toBe('—');
    expect(cell('asset', closedCsp)).not.toContain('Underlying');
    expect(cell('evaluation', closedCsp)).toBe('—');
    expect(cell('net', closedCsp)).toBe('+$97.92');
    expect(cell('return', closedCsp)).toContain('+6.39%');
  });

  it('an unusable quote shows "—", with its time', () => {
    const t = {
      ...condor,
      now: { ...condorNow, price: null, value: null, openPnl: null, net: null, returnPct: null },
    };
    expect(cell('now', t)).toBe('— at the touch · exit check Dec 9, 3:45 PM ET');
  });
});
