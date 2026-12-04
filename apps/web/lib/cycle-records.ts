import type { PerformanceTradeDto, PerformanceTradeLegDto } from '@tm/contracts';
import { formatMoney } from '@/lib/backtest-text';

/**
 * Words for one live cycle record (cycle-records brief v0.2 §3.1): what was
 * traded, how it was entered and left, and for how long. Shared by the
 * strategy page's Trades, Execution › Cycles and Performance › Trades, which
 * all read the same cycle-trades computation.
 */

/** The instruments a cycle traded, in leg order, each once: "COIN" or "SPY / QQQ". */
export function assetText(t: Pick<PerformanceTradeDto, 'legs'>): string {
  return [...new Set(t.legs.map((l) => l.symbol))].join(' / ') || '—';
}

/** "Buy 44 COIN at $111.88" (a long leg) or "Sell 1 SPY… at $15.33" (sold to open). */
export function entryText(l: PerformanceTradeLegDto): string {
  return `${l.side === 'long' ? 'Buy' : 'Sell'} ${l.opened} ${l.symbol} at ${formatMoney(l.averageOpen)}`;
}

/** "Sell 44 at $97.14", "Buy back 1 at $14.35"; null while none of the leg has closed. */
export function exitText(l: PerformanceTradeLegDto): string | null {
  if (!l.averageClose || Number(l.closed) === 0) return null;
  return `${l.side === 'long' ? 'Sell' : 'Buy back'} ${l.closed} at ${formatMoney(l.averageClose)}`;
}

/** What the entry fills came to, all legs, before fees. */
export function totalCost(t: Pick<PerformanceTradeDto, 'legs'>): number {
  return t.legs.reduce((sum, l) => sum + Number(l.cost), 0);
}

/** What the closing fills came to; null when nothing has closed. */
export function totalProceeds(t: Pick<PerformanceTradeDto, 'legs'>): number | null {
  const closed = t.legs.filter((l) => l.proceeds !== null);
  return closed.length === 0 ? null : closed.reduce((sum, l) => sum + Number(l.proceeds), 0);
}

/** "1 trading day", "12 trading days" (NYSE days, counting the day it opened: N221). */
export function daysHeldText(days: number): string {
  return `${days.toLocaleString('en-US')} trading day${days === 1 ? '' : 's'}`;
}

/** The record's status: Open while any lot it opened is held. */
export function recordStatus(t: Pick<PerformanceTradeDto, 'closedAt'>): 'Open' | 'Closed' {
  return t.closedAt === null ? 'Open' : 'Closed';
}

/** How it ended in words; an open cycle has no ending yet. */
export function reasonText(t: Pick<PerformanceTradeDto, 'closedAt' | 'ending'>): string {
  if (t.closedAt === null) return '—';
  return t.ending?.label ?? 'Not recorded';
}
