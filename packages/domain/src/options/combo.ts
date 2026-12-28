import { shownPct } from '../decimals';
import Decimal from 'decimal.js';
import type { PlannedOrder, StrategyDefinition } from '../strategy/schema';
import { isOptionLeg } from '../strategy/schema';
import { yearsTo } from './chain';
import { coveredOf } from './covered';
import { optionReserve } from './reserve';
import { bsmDelta, impliedVolatility, type OptionRight } from './pricing';
import { OPTIONS_DEFAULTS } from './trading';

/**
 * Combos (options brief v0.2 §§3, 7.2, 7.3, 8.1; ADR 0123, Phase O2): the
 * options legs of one Entry on one underlying and one expiry, traded as one
 * multi-leg order. Shared by validation, the paper runtime and the back test.
 *
 * - Boundedness is proven at save time from the legs' rights and sides alone:
 *   the expiry payoff is piecewise linear with breakpoints at the strikes, so it
 *   is bounded below iff the slope beyond the highest strike (the net number of
 *   calls held) is not negative. A short put not covered by a long put is a
 *   cash-secured put when it stands alone (Phase O3, covered.ts).
 * - Dollars come at pricing time: max loss from the net price obtained, and
 *   the broker-shaped buying power (Alpaca reserves the full width of a credit
 *   combo, ignoring the credit).
 */

/** One leg of a priced combo: a signed number of contracts per set (+ held, − sold). */
export interface ComboLeg {
  right: OptionRight;
  strike: Decimal.Value;
  /** Contracts per set, signed: positive bought, negative sold. */
  quantity: number;
}

/** What the legs pay at expiry per set and per share, at underlying price `s`. */
export function payoffAt(legs: readonly ComboLeg[], s: Decimal.Value): Decimal {
  const S = new Decimal(s);
  let total = new Decimal(0);
  for (const l of legs) {
    const k = new Decimal(l.strike);
    const v = l.right === 'call' ? Decimal.max(S.minus(k), 0) : Decimal.max(k.minus(S), 0);
    total = total.plus(v.times(l.quantity));
  }
  return total;
}

export interface ComboShape {
  /** The payoff has a finite minimum. */
  bounded: boolean;
  /** The lowest payoff per share at expiry (≤ 0 when some price loses), when bounded. */
  worst: Decimal | undefined;
  /** The highest payoff per share at expiry, or undefined when it grows without bound. */
  best: Decimal | undefined;
}

/** The expiry payoff's extremes per share, from price 0, each strike and the slope beyond. */
export function comboShape(legs: readonly ComboLeg[]): ComboShape {
  const strikes = [...new Set(legs.map((l) => new Decimal(l.strike).toString()))]
    .map((k) => new Decimal(k))
    .sort((a, b) => a.cmp(b));
  const points = [new Decimal(0), ...strikes];
  const values = points.map((p) => payoffAt(legs, p));
  // Beyond the highest strike the payoff moves by the net calls held per unit of price.
  const slope = legs.filter((l) => l.right === 'call').reduce((n, l) => n + l.quantity, 0);
  const min = Decimal.min(...values);
  const max = Decimal.max(...values);
  return {
    bounded: slope >= 0,
    worst: slope >= 0 ? min : undefined,
    best: slope > 0 ? undefined : max,
  };
}

/** Net debit per share of one set at these per-share prices (+ paid, − received). */
export function netDebit(legs: readonly ComboLeg[], prices: readonly Decimal.Value[]): Decimal {
  return legs.reduce(
    (sum, l, i) => sum.plus(new Decimal(prices[i] ?? 0).times(l.quantity)),
    new Decimal(0),
  );
}

const MULT = OPTIONS_DEFAULTS.standardMultiplier;

/**
 * §7.3 at pricing time: the most one set can lose at expiry, in dollars, at
 * a net debit per share (negative is a credit). Undefined when unbounded.
 */
export function comboMaxLoss(
  legs: readonly ComboLeg[],
  debit: Decimal.Value,
  multiplier: Decimal.Value = MULT,
): Decimal | undefined {
  const { worst } = comboShape(legs);
  if (worst === undefined) return undefined;
  return Decimal.max(new Decimal(debit).minus(worst), 0).times(multiplier);
}

/** The most one set can make at expiry, in dollars, or undefined when unbounded. */
export function comboMaxProfit(
  legs: readonly ComboLeg[],
  debit: Decimal.Value,
  multiplier: Decimal.Value = MULT,
): Decimal | undefined {
  const { best } = comboShape(legs);
  if (best === undefined) return undefined;
  return Decimal.max(best.minus(debit), 0).times(multiplier);
}

/**
 * §8.1 buying power, shaped as Alpaca reserves it, per set: the full width a
 * combo can lose at expiry before any credit, plus any debit paid. A 95/90 put
 * and 105/110 call condor reserves $500 whatever credit it took.
 */
export function comboBuyingPower(
  legs: readonly ComboLeg[],
  debit: Decimal.Value,
  multiplier: Decimal.Value = MULT,
): Decimal | undefined {
  // The one coverage rule (N470): every reserve in the app comes from optionReserve.
  return optionReserve(legs, { debit, multiplier });
}

/** Greatest common divisor, for a combo's ratios in lowest terms (§5.5). */
export function gcd(values: readonly number[]): number {
  const g2 = (a: number, b: number): number => (b === 0 ? a : g2(b, a % b));
  return values.reduce((g, v) => g2(g, Math.abs(v)), 0);
}

// ---------------------------------------------------------------------------
// Combos in a definition
// ---------------------------------------------------------------------------

export interface DefinitionCombo {
  underlyingId: string;
  accountId: string;
  legs: PlannedOrder[];
}

/** The options legs of `orders` on one underlying and account, when there are two or more (§3). */
export function optionCombos(orders: readonly PlannedOrder[]): DefinitionCombo[] {
  const by = new Map<string, DefinitionCombo>();
  for (const o of orders) {
    if (!isOptionLeg(o)) continue;
    const key = `${o.instrumentId}|${o.accountId}`;
    const c = by.get(key) ?? { underlyingId: o.instrumentId, accountId: o.accountId, legs: [] };
    c.legs.push(o);
    by.set(key, c);
  }
  return [...by.values()].filter((c) => c.legs.length >= 2);
}

/**
 * Whether a definition's Entry holds a combo, or sells an option to open
 * other than as a covered call or cash-secured put (level 3, §5.4; O3).
 */
export const hasCombo = (def: StrategyDefinition) =>
  optionCombos(def.entry.orders).length > 0 ||
  def.entry.orders.some((o) => isOptionLeg(o) && o.side === 'sell_short' && !coveredOf(def, o));

/** The signed contracts per set of an Entry leg: bought is positive, sold to open negative. */
export function legSign(o: Pick<PlannedOrder, 'side'>): 1 | -1 {
  return o.side === 'sell_short' ? -1 : 1;
}

export type ComboProblem =
  | 'options_naked_call'
  | 'options_cash_secured_put'
  | 'options_combo_expiry'
  | 'options_combo_size'
  | 'options_combo_legs';

/**
 * §7.3 at save time: why this combo's structure is refused, or undefined.
 * Rights and signs decide boundedness; strikes aren't known until pricing.
 */
export function comboStructureProblem(
  legs: readonly PlannedOrder[],
): { code: ComboProblem; message: string } | undefined {
  const spec = (o: PlannedOrder) => o.option;
  if (legs.length > 4)
    return {
      code: 'options_combo_legs',
      message: `A combo has at most 4 options legs; this one has ${legs.length}`,
    };
  const first = spec(legs[0] as PlannedOrder)?.expiryRule;
  if (
    legs.some((o) => {
      const r = spec(o)?.expiryRule;
      return (
        !r ||
        !first ||
        r.targetDte !== first.targetDte ||
        r.minDte !== first.minDte ||
        !!r.skipNoOpenInterest !== !!first.skipNoOpenInterest
      );
    })
  )
    return {
      code: 'options_combo_expiry',
      message:
        'The options legs of a combo share one expiry: give them the same days to expiry, minimum and skip of expiries with no open interest',
    };
  if (legs.some((o) => o.quantity.type !== 'units' || !/^\d+$/.test(o.quantity.value)))
    return {
      code: 'options_combo_size',
      message: 'Size each leg of a combo in whole contracts, so the legs keep their ratio',
    };
  const net = (right: OptionRight) =>
    legs
      .filter((o) => spec(o)?.right === right)
      .reduce((n, o) => n + legSign(o) * Number(o.quantity.value), 0);
  if (net('call') < 0)
    return {
      code: 'options_naked_call',
      message:
        'This combo sells more calls than it buys, so its loss has no limit as the price rises: buy a call for each call sold',
    };
  if (net('put') < 0)
    return {
      code: 'options_cash_secured_put',
      message:
        'This combo sells more puts than it buys: buy a put for each put sold, or sell one put on its own as a cash-secured put',
    };
  return undefined;
}

// ---------------------------------------------------------------------------
// The delta rule's app-computed Greeks (Phase O2)
// ---------------------------------------------------------------------------

/**
 * The rate the app's own delta uses when the broker gives no Greeks: a flat
 * 4%, continuously compounded, no dividend yield. Delta near the money moves
 * little with the rate, so the pick it gives is the broker's in all but ties.
 */
export const APP_GREEKS_RATE = 0.04;

/**
 * A contract's delta from its own price (the quote's mid on paper, the bar's
 * close in a back test): implied volatility first, then Black-Scholes delta.
 * Undefined when the price says nothing (no time left, below intrinsic).
 */
export function appDelta(input: {
  right: OptionRight;
  strike: Decimal.Value;
  expiry: string;
  decisionDate: string;
  price: Decimal.Value;
  underlyingPrice: Decimal.Value;
}): number | undefined {
  const T = yearsTo(input.decisionDate, input.expiry);
  const base = {
    S: new Decimal(input.underlyingPrice).toNumber(),
    K: new Decimal(input.strike).toNumber(),
    T,
    r: APP_GREEKS_RATE,
    q: 0,
  };
  const sigma = impliedVolatility(input.right, new Decimal(input.price).toNumber(), base);
  if (sigma === undefined) return undefined;
  const d = bsmDelta(input.right, { ...base, sigma });
  return Number.isFinite(d) ? d : undefined;
}

// ---------------------------------------------------------------------------
// §8.1 Exposure of what is held (Phase O2)
// ---------------------------------------------------------------------------

export interface HeldContract {
  underlyingId: string;
  right: OptionRight;
  strike: Decimal.Value;
  /** Signed contracts held: + long, − short. */
  quantity: Decimal.Value;
  /** Per-share mark. */
  mark: Decimal.Value;
  multiplier: Decimal.Value;
}

/**
 * The exposure of the contracts held on each underlying (§8.1): what they can
 * still lose by expiry from their marks, i.e. their net value now less their
 * worst expiry payoff. For long contracts alone that is their premium value,
 * exactly as Phase O1 counted it; for a defined-risk combo it is its max loss
 * from here (a $5-wide condor taken for 1.50 counts $350, not its legs' sum).
 * A structure with no limit to its loss (never saved, §7.3) counts its legs'
 * whole premium values, as before.
 */
export function heldOptionsExposure(held: readonly HeldContract[]): Decimal {
  const by = new Map<string, HeldContract[]>();
  for (const h of held) by.set(h.underlyingId, [...(by.get(h.underlyingId) ?? []), h]);
  let total = new Decimal(0);
  for (const group of by.values()) {
    const legsValue = group.reduce(
      (s, h) => s.plus(new Decimal(h.quantity).abs().times(h.mark).times(h.multiplier)),
      new Decimal(0),
    );
    const anyShort = group.some((h) => new Decimal(h.quantity).lt(0));
    const mult = new Decimal(group[0]?.multiplier ?? MULT);
    const { worst } = comboShape(
      group.map((h) => ({
        right: h.right,
        strike: h.strike,
        quantity: new Decimal(h.quantity).toNumber(),
      })),
    );
    if (!anyShort || worst === undefined) {
      total = total.plus(legsValue);
      continue;
    }
    const net = group.reduce(
      (s, h) => s.plus(new Decimal(h.quantity).times(h.mark).times(h.multiplier)),
      new Decimal(0),
    );
    total = total.plus(Decimal.max(net.minus(worst.times(mult)), 0));
  }
  return total;
}

/**
 * O244 (2026-11-27): the account exposure limit counts option contracts as
 * the strategy limit does, by what they can still lose (a combo its max loss),
 * one run at a time: each run's contracts are its own structure, and contracts
 * of different runs are never paired into a combo.
 */
export function accountOptionsExposure(
  held: readonly (HeldContract & { runtimeId: string })[],
): Decimal {
  const byRun = new Map<string, HeldContract[]>();
  for (const { runtimeId, ...h } of held)
    byRun.set(runtimeId, [...(byRun.get(runtimeId) ?? []), h]);
  let total = new Decimal(0);
  for (const group of byRun.values()) total = total.plus(heldOptionsExposure(group));
  return total;
}

// ---------------------------------------------------------------------------
// N507 (ADR 0145): a credit set judged on its net, not its wing's spread
// ---------------------------------------------------------------------------

/** The least net credit a credit set is worked at, per share. */
export const NET_FLOOR_MIN = new Decimal('0.10');
/** ...and the least as a share of a single credit spread's width, in percent. */
export const NET_FLOOR_WIDTH_PCT = 20;
/**
 * N569: ...and of the widest constituent width for a set of two or more
 * spreads (an iron condor), in percent: the market pays far less of the width
 * for a far out-of-the-money condor than for one spread.
 */
export const NET_FLOOR_MULTI_WIDTH_PCT = 10;

/** A combo leg with its sign and strike, as the gate sees it. */
export interface NetRuleLeg {
  right: OptionRight;
  strike: Decimal.Value;
  /** +1 bought, −1 sold. */
  sign: 1 | -1;
}

/**
 * Which legs are protective wings: a bought leg further from the money than a
 * sold leg of the same right (a put below a sold put, a call above a sold
 * call). A wing's spread percentage no longer refuses the set on its own; it
 * needs only a fresh two-sided quote. Every other leg keeps the per-leg test.
 */
export function wingLegs(legs: readonly NetRuleLeg[]): boolean[] {
  return legs.map((l) => {
    if (l.sign < 0) return false;
    const k = new Decimal(l.strike);
    return legs.some(
      (s) =>
        s.sign < 0 && s.right === l.right && (l.right === 'put' ? k.lt(s.strike) : k.gt(s.strike)),
    );
  });
}

/** The set's width per share: the widest gap between a sold leg and its wing. */
export function setWidth(legs: readonly NetRuleLeg[]): Decimal | undefined {
  const wings = wingLegs(legs);
  let width: Decimal | undefined;
  legs.forEach((w, i) => {
    if (!wings[i]) return;
    for (const s of legs) {
      if (s.sign > 0 || s.right !== w.right) continue;
      const gap = new Decimal(s.strike).minus(w.strike).abs();
      if (
        w.right === 'put' ? new Decimal(w.strike).lt(s.strike) : new Decimal(w.strike).gt(s.strike)
      )
        width = width === undefined || gap.gt(width) ? gap : width;
    }
  });
  return width;
}

/** The net floor and how it was reached: its width and its percentage of it (N569). */
export interface NetFloorRule {
  floor: Decimal;
  width: Decimal;
  /** 20 for a single spread, 10 for a set of two or more spreads. */
  pct: number;
  /** How many constituent spreads (wings) the set has. */
  spreads: number;
}

/**
 * The net floor of a set with wings, per share: max($0.10, 20% of its width)
 * of credit for a single spread, max($0.10, 10% of its widest constituent
 * width) for two or more spreads in one set (N569). Undefined for a combo
 * without a wing (a straddle, a debit spread): those keep the per-leg test on
 * every leg and have no floor.
 */
export function netFloorRule(legs: readonly NetRuleLeg[]): NetFloorRule | undefined {
  const width = setWidth(legs);
  if (width === undefined || width.lte(0)) return undefined;
  const spreads = wingLegs(legs).filter(Boolean).length;
  const pct = spreads >= 2 ? NET_FLOOR_MULTI_WIDTH_PCT : NET_FLOOR_WIDTH_PCT;
  const floor = Decimal.max(NET_FLOOR_MIN, width.times(pct).div(100)).toDecimalPlaces(
    2,
    Decimal.ROUND_UP,
  );
  return { floor, width, pct, spreads };
}

/** The net floor alone (see `netFloorRule`). */
export function netFloor(legs: readonly NetRuleLeg[]): Decimal | undefined {
  return netFloorRule(legs)?.floor;
}

/** The floor's basis in words, for a refusal (N569). */
export function netFloorBasis(rule: NetFloorRule): string {
  const of = rule.spreads >= 2 ? 'its widest spread' : 'its';
  return `the larger of $0.10 and ${shownPct(rule.pct)}% of ${of} $${rule.width.toFixed(2)} width`;
}

/**
 * N574: the net limit of a sold set's walk at step `step` of `steps`, per
 * share (negative, a credit). Equal steps from the credit it was sent at,
 * `from`, to its floor; the last step is the floor itself, and no step goes
 * through it. A set sent at or under its floor stays at the floor.
 */
export function walkNet(input: {
  from: Decimal.Value;
  floor: Decimal.Value;
  step: number;
  steps: number;
}): Decimal {
  const start = new Decimal(input.from).negated();
  const floor = new Decimal(input.floor);
  const room = start.minus(floor);
  if (room.lte(0) || input.step >= input.steps) return floor.negated();
  const credit = start
    .minus(room.times(input.step).div(input.steps))
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return Decimal.max(credit, floor).negated();
}

/**
 * N648: the limit of a single sold option's walk at step `step` of `steps`,
 * per share (a credit, positive): equal steps from the mid it was sent at,
 * `from`, to its floor, rounded to the cent; the last step is the floor
 * itself and no step goes under it. The same walk as a sold set's (N574).
 */
export function walkCredit(input: {
  from: Decimal.Value;
  floor: Decimal.Value;
  step: number;
  steps: number;
}): Decimal {
  return walkNet({ ...input, from: new Decimal(input.from).negated() }).negated();
}

/**
 * N648: a single sold block's floor per share. Its minimum credit (dollars a
 * contract) when it sets one, divided by the multiplier and rounded up to the
 * cent, so the walk never takes less; else the bid at placement.
 */
export function soldLegFloor(input: {
  minCredit?: string | undefined;
  bid: Decimal.Value;
  multiplier?: Decimal.Value | undefined;
}): { floor: Decimal; basis: 'min_credit' | 'bid' } {
  if (input.minCredit !== undefined)
    return {
      floor: new Decimal(input.minCredit)
        .div(input.multiplier ?? 100)
        .toDecimalPlaces(2, Decimal.ROUND_UP),
      basis: 'min_credit',
    };
  return { floor: new Decimal(input.bid).toDecimalPlaces(2, Decimal.ROUND_UP), basis: 'bid' };
}

// ---------------------------------------------------------------------------
// N805 (ADR 0219): a block's minimum net credit, the entry guard
// ---------------------------------------------------------------------------

/**
 * N805: the block's minimum credit (dollars a set: one contract of each leg;
 * for a single sold option, dollars a contract) as a credit a share, rounded
 * up to the cent so a walk to it never takes less.
 */
export function minCreditPerShare(minCredit: string, multiplier: Decimal.Value = 100): Decimal {
  return new Decimal(minCredit).div(multiplier).toDecimalPlaces(2, Decimal.ROUND_UP);
}

/** "a $25.40 credit" or "a $30.15 debit", dollars a set. */
export function netWords(perSet: Decimal.Value): string {
  const v = new Decimal(perSet);
  return v.gte(0) ? `a $${v.toFixed(2)} credit` : `a $${v.negated().toFixed(2)} debit`;
}

/** The guard's reading: the package's net against the block's minimum, dollars a set. */
export interface NetCreditReading {
  pass: boolean;
  /** Net a set: a credit positive, a debit negative. */
  net: Decimal;
  /** The minimum credit a set. */
  min: Decimal;
  /** "net a $25.40 credit a set at the mids; the block's minimum is a $0.00 credit: met". */
  words: string;
}

/**
 * N805: "only enter if the package nets at least $X credit". `netPerShare` is
 * the package's net a share, credit positive (sold legs' prices less bought
 * legs'); the minimum is the block's `minCredit`, dollars a set. Judged a set:
 * the net times the multiplier against the minimum, so $0.00 refuses any debit.
 */
export function netCreditCheck(input: {
  minCredit: string;
  netPerShare: Decimal.Value;
  multiplier?: Decimal.Value;
  /** Where the prices came from, e.g. "at the mids" or "at its fill prices". */
  basis: string;
}): NetCreditReading {
  const net = new Decimal(input.netPerShare)
    .times(input.multiplier ?? 100)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const min = new Decimal(input.minCredit);
  const pass = net.gte(min);
  return {
    pass,
    net,
    min,
    words: `net ${netWords(net)} a set ${input.basis}; the block's minimum is a $${min.toFixed(2)} credit: ${pass ? 'met' : 'not met'}`,
  };
}
