import type { PerformanceTradeDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import { accountCycles, lastActivity } from './account-cycles';

const trade = (
  cycleId: string,
  accountId: string,
  openedAt: string,
  closedAt: string | null,
): PerformanceTradeDto =>
  ({ cycleId, openedAt, closedAt, legs: [{ accountId }] }) as unknown as PerformanceTradeDto;

describe('accountCycles (N697)', () => {
  it("keeps the account's cycles, latest activity first", () => {
    const rows = [
      trade('old-closed', 'A', '2026-12-01T15:00:00Z', '2026-12-02T15:00:00Z'),
      trade('open', 'A', '2026-12-05T15:00:00Z', null),
      trade('closed-today', 'A', '2026-11-20T15:00:00Z', '2026-12-10T15:00:00Z'),
      trade('other', 'B', '2026-12-09T15:00:00Z', null),
    ];
    expect(accountCycles(rows, 'A').map((t) => t.cycleId)).toEqual([
      'closed-today',
      'open',
      'old-closed',
    ]);
    expect(accountCycles(rows, 'B').map((t) => t.cycleId)).toEqual(['other']);
  });

  it('reads an open cycle by its entry', () => {
    expect(lastActivity(trade('x', 'A', '2026-12-05T15:00:00Z', null))).toBe(
      '2026-12-05T15:00:00Z',
    );
  });
});
