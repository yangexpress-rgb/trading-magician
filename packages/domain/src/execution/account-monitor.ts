import Decimal from 'decimal.js';
import { EQUITY_TOLERANCE } from '../performance/valuation';

/**
 * Account monitoring (brief v0.2; N468, N469, ADR 0139): the account-level
 * arithmetic behind the Accounts cards and their alerts. Runs size orders
 * against their own books while the money is shared; these figures put the
 * account's own total next to them. Read-only: nothing here holds an order.
 */

const ZERO = new Decimal(0);

/** O1: exposure above this multiple of equity warns (the Reg T overnight limit). */
export const EXPOSURE_WARN_MULTIPLE = new Decimal(2);
/** O1: above 1× equity the account is on margin (a neutral badge). */
export const EXPOSURE_MARGIN_MULTIPLE = new Decimal(1);
/** O3: books above this share of the account's equity raise an alert. */
export const OVERSUBSCRIBED_RATIO = new Decimal('1.25');

/** One opening order the app has not sent yet (Ready), in the order it will go. */
export interface QueuedOpening {
  strategyId: string;
  /** Quantity left × reference price × multiplier (§4), or the options reserve (§6). */
  value: Decimal;
  options: boolean;
}

export interface CoverageInput {
  /** The broker's buying power; undefined when it has not said. */
  buyingPower?: Decimal | undefined;
  /** The broker's options buying power; undefined when it has not said. */
  optionsBuyingPower?: Decimal | undefined;
  /** Ready opening orders, in the order they will be sent. */
  ready: readonly QueuedOpening[];
}

export interface Coverage {
  /** Buying power less the Ready opening share and ETF orders; undefined without the figure. */
  headroom: Decimal | undefined;
  /** Options buying power less the Ready opening options' reserve; undefined without options orders or the figure. */
  optionsHeadroom: Decimal | undefined;
  /** `unknown` when the broker figures needed are missing. */
  verdict: 'covered' | 'short' | 'unknown';
  /** The larger shortfall, when short. */
  shortBy: Decimal;
  /** Strategies with Ready orders that would not fit, in queue order. */
  tail: string[];
}

/**
 * §4 headroom: the broker's buying power already has the orders it holds
 * (Working) taken out, so only Ready openings are subtracted, never Working
 * ones again. Closing orders free buying power as they fill and are not netted.
 */
export function coverage(input: CoverageInput): Coverage {
  const equityOrders = input.ready.filter((o) => !o.options);
  const optionOrders = input.ready.filter((o) => o.options);
  const sum = (list: readonly QueuedOpening[]) => list.reduce((s, o) => s.plus(o.value), ZERO);
  const headroom =
    input.buyingPower === undefined ? undefined : input.buyingPower.minus(sum(equityOrders));
  const optionsHeadroom =
    optionOrders.length === 0
      ? undefined
      : (input.optionsBuyingPower ?? input.buyingPower)?.minus(sum(optionOrders));
  const unknown =
    (equityOrders.length > 0 && headroom === undefined) ||
    (optionOrders.length > 0 && optionsHeadroom === undefined) ||
    (input.ready.length === 0 && input.buyingPower === undefined);
  if (unknown) return { headroom, optionsHeadroom, verdict: 'unknown', shortBy: ZERO, tail: [] };
  const shortEquity = headroom && headroom.lt(0) ? headroom.neg() : ZERO;
  const shortOptions = optionsHeadroom && optionsHeadroom.lt(0) ? optionsHeadroom.neg() : ZERO;
  const shortBy = Decimal.max(shortEquity, shortOptions);
  if (shortBy.lte(0)) return { headroom, optionsHeadroom, verdict: 'covered', shortBy, tail: [] };
  return {
    headroom,
    optionsHeadroom,
    verdict: 'short',
    shortBy,
    tail: [
      ...new Set([
        ...tailOf(equityOrders, input.buyingPower ?? ZERO),
        ...tailOf(optionOrders, input.optionsBuyingPower ?? input.buyingPower ?? ZERO),
      ]),
    ],
  };
}

/** Walks the queue: the strategies of the orders that no longer fit. */
function tailOf(queue: readonly QueuedOpening[], room: Decimal): string[] {
  let left = room;
  const out: string[] = [];
  for (const o of queue) {
    left = left.minus(o.value);
    if (left.lt(0) && !out.includes(o.strategyId)) out.push(o.strategyId);
  }
  return out;
}

/** Long plus short market value as a multiple of equity; undefined without both. */
export function exposureMultiple(input: {
  longMarketValue?: Decimal | undefined;
  shortMarketValue?: Decimal | undefined;
  equity?: Decimal | undefined;
}): Decimal | undefined {
  const { equity } = input;
  if (!equity || equity.lte(0) || input.longMarketValue === undefined) return undefined;
  return input.longMarketValue
    .abs()
    .plus(input.shortMarketValue?.abs() ?? ZERO)
    .div(equity);
}

export type ExposureLevel = 'cash' | 'margin' | 'warn';

/** O1: neutral margin badge above 1×, a warning above 2×. */
export function exposureLevel(multiple: Decimal | undefined): ExposureLevel {
  if (!multiple) return 'cash';
  if (multiple.gt(EXPOSURE_WARN_MULTIPLE)) return 'warn';
  if (multiple.gt(EXPOSURE_MARGIN_MULTIPLE)) return 'margin';
  return 'cash';
}

/** §5: the runs' books as a share of the account's real equity (1.39 is 139%). */
export function oversubscription(
  books: readonly Decimal[],
  accountEquity: Decimal | undefined,
): Decimal | undefined {
  if (!accountEquity || accountEquity.lte(0) || books.length === 0) return undefined;
  return books.reduce((s, b) => s.plus(b), ZERO).div(accountEquity);
}

/** One instrument the valuation could not price, with what each side values it at. */
export interface UnmarkedGap {
  /** What the broker values the holding at (signed). */
  brokerValue: Decimal;
  /** What the app counts it at: its cost (signed), since it has no mark. */
  appValue: Decimal;
}

/**
 * §7.4: whether the broker's equity differs from the app's only because the
 * valuation holds unpriced options at cost (the +$201.88 of 2026-11-27). The
 * difference less what those holdings explain must be within the tolerance.
 */
export function explainedByUnmarkedOptions(
  difference: Decimal,
  gaps: readonly UnmarkedGap[],
): boolean {
  if (gaps.length === 0) return false;
  const explained = gaps.reduce((s, g) => s.plus(g.brokerValue.minus(g.appValue)), ZERO);
  return difference.minus(explained).abs().lte(EQUITY_TOLERANCE);
}
