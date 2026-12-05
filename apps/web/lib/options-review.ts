import type { PerformanceTradeDto } from '@tm/contracts';
import { reasonText } from '@/lib/cycle-records';

/**
 * The post-cycle review strip (cycle-records brief v0.2 §4.5): per options
 * strategy, over its completed cycles — how many, the win rate, the average
 * net P/L and days held, and net P/L grouped by how each ended. Read from the
 * same cycle records the Trades lists show, so its total is their sum and the
 * groups add up to it. State machines are left out, as in every cycle count.
 */
export interface OptionsReview {
  strategyId: string;
  strategyName: string;
  strategyNumber: string | null;
  completed: number;
  wins: number;
  /** Percent, to one place; null with nothing completed. */
  winRatePct: string | null;
  net: string;
  averageNet: string | null;
  averageDaysHeld: string | null;
  /** By ending, largest share of the total's size first. */
  byEnding: { label: string; cycles: number; net: string }[];
}

const cents = (cents: number) => (cents / 100).toFixed(2);
const toCents = (v: string | null) => Math.round(Number(v ?? 0) * 100);

/** One strip per options strategy among these records, in the order they first appear. */
export function optionsReviews(trades: readonly PerformanceTradeDto[]): OptionsReview[] {
  // An options strategy: any of its cycles traded options; all its cycles count (a covered call's shares too).
  const options = new Set(trades.filter((t) => t.option).map((t) => t.strategyId));
  const by = new Map<string, PerformanceTradeDto[]>();
  for (const t of trades)
    if (!t.machine && options.has(t.strategyId))
      by.set(t.strategyId, [...(by.get(t.strategyId) ?? []), t]);
  return [...by.entries()].map(([strategyId, own]) => {
    const done = own.filter((t) => t.closedAt !== null && t.net !== null);
    const first = own[0];
    // Whole cents, so the groups add up to the total exactly.
    const total = done.reduce((s, t) => s + toCents(t.net), 0);
    const wins = done.filter((t) => toCents(t.net) > 0).length;
    const groups = new Map<string, { cycles: number; cents: number }>();
    for (const t of done) {
      const label = reasonText(t);
      const g = groups.get(label) ?? { cycles: 0, cents: 0 };
      g.cycles += 1;
      g.cents += toCents(t.net);
      groups.set(label, g);
    }
    const n = done.length;
    return {
      strategyId,
      strategyName: first?.strategyName ?? '',
      strategyNumber: first?.strategyNumber ?? null,
      completed: n,
      wins,
      winRatePct: n === 0 ? null : ((wins / n) * 100).toFixed(1),
      net: cents(total),
      averageNet: n === 0 ? null : (total / n / 100).toFixed(2),
      averageDaysHeld: n === 0 ? null : (done.reduce((s, t) => s + t.daysHeld, 0) / n).toFixed(1),
      byEnding: [...groups.entries()]
        .map(([label, g]) => ({ label, cycles: g.cycles, net: cents(g.cents) }))
        .sort((a, b) => Math.abs(toCents(b.net)) - Math.abs(toCents(a.net)) || b.cycles - a.cycles),
    };
  });
}
