import type { PositionDto } from '@tm/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
}));
import { PositionCards } from './phone-cards';

/** Phone position cards; the Holdings pop-up shows them without account or Close (N681). */
const p = {
  runtimeId: 'r1',
  versionId: 'v1',
  category: 'stock_etf',
  runtimeStatus: 'stopped',
  strategyId: 's1',
  strategyName: 'Earnings breakout',
  strategyNumber: 'S00039-SD',
  instrumentId: 'i1',
  symbol: 'SQQQ',
  accountId: 'a1',
  accountName: 'Alpaca paper ••••4BD4',
  accountMode: 'paper',
  quantity: '460',
  averageCost: '44.1092',
  lastFillPrice: '44.10',
  lastFillAt: '2026-12-09T15:00:00Z',
  lastPrice: '45.85',
  lastPriceAt: '2026-12-09T21:00:00Z',
  lastPriceStale: false,
  multiplier: '1',
  marketValue: '21091.00',
  unrealized: '800.79',
  unrealizedPct: '3.95',
  closing: false,
  lastClose: null,
} as unknown as PositionDto;

describe('PositionCards', () => {
  it('shows account and Close on Execution › Positions', () => {
    const html = renderToStaticMarkup(
      <PositionCards positions={[p]} when={() => 'now'} onClose={() => {}} />,
    );
    expect(html).toContain('Close SQQQ');
    expect(html).toContain('4BD4');
  });

  it('leaves both out in the Holdings pop-up', () => {
    const html = renderToStaticMarkup(
      <PositionCards positions={[p]} when={() => 'now'} showAccount={false} />,
    );
    expect(html).toContain('S00039-SD');
    expect(html).toContain('Long 460');
    expect(html).not.toContain('Close SQQQ');
    expect(html).not.toContain('4BD4');
  });
});
