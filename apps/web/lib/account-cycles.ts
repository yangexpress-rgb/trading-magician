import type { PerformanceTradeDto } from '@tm/contracts';

/** When a cycle last did something: its close, or its entry while still open. */
export function lastActivity(t: PerformanceTradeDto): string {
  return t.closedAt && Date.parse(t.closedAt) > Date.parse(t.openedAt) ? t.closedAt : t.openedAt;
}

/** The cycles that traded in an account, latest activity first (phone Home Runs, N697). */
export function accountCycles(
  trades: PerformanceTradeDto[],
  accountId: string,
): PerformanceTradeDto[] {
  return trades
    .filter((t) => t.legs.some((l) => l.accountId === accountId))
    .sort((a, b) => Date.parse(lastActivity(b)) - Date.parse(lastActivity(a)));
}
