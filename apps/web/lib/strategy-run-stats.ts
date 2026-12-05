import type { PerformanceTradeDto } from '@tm/contracts';

/**
 * A strategy's run statistics for its execution page (N615): over every live
 * cycle of all its runs, read from the same cycle records the Cycles list
 * shows, so the totals are that list's sums. A state machine's cycles are left
 * out of counts and win rate, as everywhere (cycle-records brief v0.2 §3.5).
 */
export interface StrategyRunStats {
  /** Cycles counted (state machine cycles left out). */
  cycles: number;
  completed: number;
  open: number;
  wins: number;
  losses: number;
  /** Percent, to one place; null with nothing completed. */
  winRatePct: string | null;
  /** Realised net P/L of the completed cycles. */
  net: string;
  averageNet: string | null;
  averageWin: string | null;
  averageLoss: string | null;
  /** Average return % of the completed cycles that have one. */
  averageReturnPct: string | null;
  averageDaysHeld: string | null;
  best: string | null;
  worst: string | null;
  /** Gross wins over gross losses; null without a loss or a win. */
  profitFactor: string | null;
  /** Cycles left out because they belong to a state machine. */
  machineCycles: number;
}

const toCents = (v: string | null) => Math.round(Number(v ?? 0) * 100);
const money = (cents: number) => (cents / 100).toFixed(2);

export function strategyRunStats(trades: readonly PerformanceTradeDto[]): StrategyRunStats {
  const counted = trades.filter((t) => !t.machine);
  const done = counted.filter((t) => t.closedAt !== null && t.net !== null);
  const nets = done.map((t) => toCents(t.net));
  const winsC = nets.filter((c) => c > 0);
  const lossesC = nets.filter((c) => c < 0);
  const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
  const n = done.length;
  const returns = done.flatMap((t) => (t.returnPct === null ? [] : [Number(t.returnPct)]));
  const grossWin = sum(winsC);
  const grossLoss = -sum(lossesC);
  return {
    cycles: counted.length,
    completed: n,
    open: counted.filter((t) => t.closedAt === null).length,
    wins: winsC.length,
    losses: lossesC.length,
    winRatePct: n === 0 ? null : ((winsC.length / n) * 100).toFixed(1),
    net: money(sum(nets)),
    averageNet: n === 0 ? null : (sum(nets) / n / 100).toFixed(2),
    averageWin: winsC.length === 0 ? null : (grossWin / winsC.length / 100).toFixed(2),
    averageLoss: lossesC.length === 0 ? null : (-grossLoss / lossesC.length / 100).toFixed(2),
    averageReturnPct: returns.length === 0 ? null : (sum(returns) / returns.length).toFixed(2),
    averageDaysHeld: n === 0 ? null : (done.reduce((s, t) => s + t.daysHeld, 0) / n).toFixed(1),
    best: n === 0 ? null : money(Math.max(...nets)),
    worst: n === 0 ? null : money(Math.min(...nets)),
    profitFactor: grossWin === 0 || grossLoss === 0 ? null : (grossWin / grossLoss).toFixed(2),
    machineCycles: trades.length - counted.length,
  };
}
