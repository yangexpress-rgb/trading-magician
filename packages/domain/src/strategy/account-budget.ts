import { shownPct } from '../decimals';
import Decimal from 'decimal.js';
import type { MachineDefinition } from './machine-schema';
import { isOptionLeg, type StrategyDefinition } from './schema';

/**
 * Account capital budget and the daily loss limit rule at Start (N781, spec
 * Dec 18 P1-2).
 *
 * A run's allocation is its starting capital (the strategy's initial capital,
 * N533). The runs on one account may together hold at most the account's
 * equity × its headroom (100% unless the account says otherwise), so two
 * strategies can't both plan on the same dollars.
 *
 * A strategy that sells options or trades a leveraged or volatility ETF can
 * lose more than its allocation in a day, so it needs its own daily loss
 * limit to start.
 */

/** Leveraged and volatility ETFs whose strategies need a daily loss limit (spec P1-2). */
export const LOSS_LIMIT_ETFS: readonly string[] = ['SQQQ', 'TQQQ', 'UVXY', 'SVXY', 'VXX'];

const money = (d: Decimal.Value) =>
  `$${new Decimal(d).toNumber().toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export interface AllocationRun {
  /** The strategy's S number and name, as the refusal names it. */
  label: string;
  /** Its starting capital. */
  capital: Decimal.Value;
}

export interface AllocationCheck {
  /** The account's equity now: the broker's when known, else the app's. */
  equity: Decimal.Value;
  /** % of equity the runs may hold together; 100 = the whole account. */
  headroomPct: Decimal.Value;
  /** The runs already on the account (running or paused). */
  running: readonly AllocationRun[];
  /** The allocation of the run being started. */
  adding: Decimal.Value;
}

export interface AllocationResult {
  ok: boolean;
  budget: string;
  allocated: string;
  after: string;
  /** In words with every number, for the refusal and the Start dialog. */
  message: string;
}

/** Whether a new run fits the account's allocation budget, with the numbers. */
export function allocationBudget(input: AllocationCheck): AllocationResult {
  const budget = new Decimal(input.equity).times(input.headroomPct).div(100).toDecimalPlaces(2);
  const allocated = input.running.reduce((s, r) => s.plus(r.capital), new Decimal(0));
  const after = allocated.plus(input.adding);
  const ok = after.lte(budget);
  const others =
    input.running.length === 0
      ? 'no other runs'
      : `${input.running.length} ${input.running.length === 1 ? 'run' : 'runs'} holding ${money(allocated)} (${input.running.map((r) => `${r.label} ${money(r.capital)}`).join(', ')})`;
  const headroom = new Decimal(input.headroomPct).toFixed(2);
  const message = ok
    ? `Allocations on the account come to ${money(after)} of its ${money(budget)} budget.`
    : `This run's allocation of ${money(input.adding)} with ${others} comes to ${money(after)}, more than the account's budget of ${money(budget)} (equity ${money(input.equity)} × ${shownPct(headroom)}%). Lower the initial capital, stop another run, or raise the account's allocation headroom.`;
  return {
    ok,
    budget: budget.toFixed(2),
    allocated: allocated.toFixed(2),
    after: after.toFixed(2),
    message,
  };
}

/** Whether a rules definition sells options to open: a short leg anywhere, or a process that sells. */
export function sellsOptions(def: StrategyDefinition): boolean {
  const legs = [...def.entry.orders, ...(def.groups ?? []).flatMap((g) => g.entry.orders)];
  return legs.some((o) => isOptionLeg(o) && o.side === 'sell_short');
}

/** The strategy's own daily loss limit, whichever form it is. */
export function strategyDailyLossLimit(
  def: StrategyDefinition | MachineDefinition | { risk: { dailyLossLimit?: string | undefined } },
): string | undefined {
  return def.risk.dailyLossLimit ?? undefined;
}

/**
 * Why the strategy needs a daily loss limit to start, or null when it doesn't
 * or has one. `symbols` are the symbols it orders; `extra` the account's own
 * additions to {@link LOSS_LIMIT_ETFS}.
 */
export function lossLimitRequirement(input: {
  sellsOptions: boolean;
  symbols: readonly string[];
  extra?: readonly string[] | undefined;
  dailyLossLimit: string | undefined;
}): string | null {
  if (input.dailyLossLimit) return null;
  const listed = new Set([...LOSS_LIMIT_ETFS, ...(input.extra ?? [])].map((s) => s.toUpperCase()));
  const hits = [...new Set(input.symbols.map((s) => s.toUpperCase()))].filter((s) => listed.has(s));
  const why = [
    ...(input.sellsOptions ? ['sells options'] : []),
    ...(hits.length > 0
      ? [
          `trades ${hits.length === 1 ? 'a leveraged or volatility ETF' : 'leveraged or volatility ETFs'} (${hits.join(', ')})`,
        ]
      : []),
  ];
  if (why.length === 0) return null;
  return `This strategy ${why.join(' and ')}, so it needs its own daily loss limit to start. Set one under Risk.`;
}
