import type { PositionDto } from '@tm/contracts';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/components/list/layout-actions', () => ({}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
}));
import { positionsOfHolding } from './holding-positions';

/** Holdings row pop-up (N679): the runs' positions in one instrument on one account. */
const pos = (over: Partial<PositionDto>) =>
  ({
    runtimeId: 'r1',
    accountId: 'acct-a',
    instrumentId: 'i-sqqq',
    symbol: 'SQQQ',
    quantity: '10',
    ...over,
  }) as PositionDto;

describe('positionsOfHolding', () => {
  const all = [
    pos({ runtimeId: 'r1' }),
    pos({ runtimeId: 'r2', quantity: '450' }),
    pos({ runtimeId: 'r3', accountId: 'acct-b' }),
    pos({ runtimeId: 'r4', instrumentId: 'i-coin', symbol: 'COIN' }),
  ];

  it('keeps every run holding the instrument on this account, and only those', () => {
    const rows = positionsOfHolding(all, 'acct-a', { instrumentId: 'i-sqqq', symbol: 'SQQQ' });
    expect(rows.map((p) => p.runtimeId)).toEqual(['r1', 'r2']);
  });

  it('matches by symbol when the app does not know the instrument', () => {
    const rows = positionsOfHolding(all, 'acct-a', { instrumentId: null, symbol: 'COIN' });
    expect(rows.map((p) => p.runtimeId)).toEqual(['r4']);
  });

  it('is empty when no run holds it', () => {
    expect(positionsOfHolding(all, 'acct-a', { instrumentId: 'i-x', symbol: 'X' })).toEqual([]);
  });
});
