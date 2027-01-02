import Decimal from 'decimal.js';
import { reservationFor, type BracketCosts } from './ledger';

/**
 * N1005, Phase 3a-2: the maximum entry price and the shares of a bracket entry (spec v0.3
 * sections 1 and 4, D4, O2).
 */

/** The US stock tick: $0.01 at $1 and above, $0.0001 below (Reg NMS rule 612). */
export function tickFor(price: Decimal): Decimal {
  return price.gte(1) ? new Decimal('0.01') : new Decimal('0.0001');
}

/** Section 1: U = S ÷ maxEntryRatio, rounded down to a valid tick (A7). */
export function maxEntryPrice(stop: Decimal, maxEntryRatio: Decimal): Decimal {
  const raw = stop.div(maxEntryRatio);
  const tick = tickFor(raw);
  return raw.div(tick).floor().times(tick);
}

/** The cap that set the shares, in the order the caps are applied. */
export type SizingBind = 'risk' | 'order_size' | 'exposure' | 'cash';

export type SizingProblem = 'no_risk' | 'below_minimum_shares';

export interface BracketSizing {
  /** Shares from the risk budget alone. */
  planned: Decimal;
  /** Shares after every cap: what the entry is placed for (0 when refused). */
  shares: Decimal;
  binding: SizingBind;
  /** The risk budget in dollars: riskPct% of equity. */
  budget: Decimal;
  /** The reservation the shares need (O2). */
  reservation: Decimal;
  problem?: SizingProblem;
}

export interface SizingInput {
  /** Portfolio equity marked to market at the confirmation close (D4). */
  equity: Decimal;
  maxEntry: Decimal;
  stop: Decimal;
  /** The research risk setting, in percent (0.5 at the baseline). */
  riskPct: Decimal;
  minShares: number;
  /** Available cash: total cash less open reservations (section 4.1). */
  available: Decimal;
  costs: BracketCosts;
  /** The strategy's order-size limit, in dollars, if it has one. */
  maxOrderNotional?: Decimal | undefined;
  /** The strategy's exposure limit, and what it holds and has reserved for entries now. */
  maxExposure?: Decimal | undefined;
  exposureUsed?: Decimal | undefined;
}

/**
 * D4: shares = floor(riskPct% × equity ÷ (U − S)), sized from the maximum entry U. Each cap can
 * only lower it, in order: the order-size limit, the exposure limit, then available cash for
 * the whole reservation (shares × U, commission and slippage allowance). The cap that binds is
 * named. Fewer than `minShares` places nothing.
 */
export function bracketShares(x: SizingInput): BracketSizing {
  const zero = new Decimal(0);
  const budget = x.equity.times(x.riskPct).div(100);
  const perShare = x.maxEntry.minus(x.stop);
  if (perShare.lte(0))
    return {
      planned: zero,
      shares: zero,
      binding: 'risk',
      budget,
      reservation: zero,
      problem: 'no_risk',
    };
  const planned = Decimal.max(budget.div(perShare).floor(), 0);
  let shares = planned;
  let binding: SizingBind = 'risk';
  const cap = (limit: Decimal, why: SizingBind) => {
    const n = Decimal.max(limit.floor(), 0);
    if (n.lt(shares)) {
      shares = n;
      binding = why;
    }
  };
  if (x.maxOrderNotional) cap(x.maxOrderNotional.div(x.maxEntry), 'order_size');
  if (x.maxExposure) cap(x.maxExposure.minus(x.exposureUsed ?? zero).div(x.maxEntry), 'exposure');
  // Cash: the most shares whose whole reservation fits. A minimum commission makes it
  // non-linear, so step down from the linear bound until it fits.
  if (reservationFor(shares, x.maxEntry, x.costs).gt(x.available)) {
    const unit = x.maxEntry
      .times(new Decimal(1).plus(x.costs.slippageBps.div(10_000)))
      .plus(x.costs.commissionPerShare);
    let n = Decimal.min(shares, Decimal.max(x.available.div(unit).floor(), 0));
    while (n.gt(0) && reservationFor(n, x.maxEntry, x.costs).gt(x.available)) n = n.minus(1);
    shares = n;
    binding = 'cash';
  }
  const reservation = reservationFor(shares, x.maxEntry, x.costs);
  if (shares.lt(x.minShares))
    return {
      planned,
      shares: zero,
      binding,
      budget,
      reservation: zero,
      problem: 'below_minimum_shares',
    };
  return { planned, shares, binding, budget, reservation };
}
