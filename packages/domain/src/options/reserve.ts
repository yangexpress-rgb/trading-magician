import Decimal from 'decimal.js';
import { comboShape, type ComboLeg } from './combo';
import { OPTIONS_DEFAULTS } from './trading';

/**
 * The one coverage rule for options (account monitoring brief v0.2 §6; N470,
 * ADR 0139): the cash the broker-shaped rule sets aside for option legs.
 *
 * - Per set, the full width the legs can lose at expiry before any credit,
 *   plus any debit paid (Alpaca reserves a credit combo's full width, O241):
 *   a 95/90 put spread reserves $500 whatever credit it took.
 * - A put sold alone is the same rule: it can lose its strike at a stock
 *   price of 0, so it reserves strike × 100 (the Wheel's G3 cash).
 * - A bought option reserves only what it costs.
 * - Shares held per set count as calls at strike 0 (they pay the stock price
 *   at expiry), so a covered call reserves nothing beyond the shares, which
 *   their own order counts.
 *
 * Undefined when the legs, as given, can lose without limit (a call sold
 * without shares to cover it).
 *
 * The pre-trade combo reserve, the single sold put's buying power, a sold
 * set's reserve, the Wheel's working-order cash and the Accounts card's
 * reservations all come from here, so the card and the order checks agree.
 */
export function optionReserve(
  legs: readonly ComboLeg[],
  options: {
    /** Net debit per share of one set (+ paid, − received); credits are ignored. */
    debit?: Decimal.Value | undefined;
    /** Sets of the legs; default 1. */
    sets?: Decimal.Value | undefined;
    multiplier?: Decimal.Value | undefined;
    /** Shares of the underlying held per set. */
    sharesPerSet?: Decimal.Value | undefined;
  } = {},
): Decimal | undefined {
  const multiplier = new Decimal(options.multiplier ?? OPTIONS_DEFAULTS.standardMultiplier);
  const shares = new Decimal(options.sharesPerSet ?? 0);
  const all: ComboLeg[] = shares.gt(0)
    ? [...legs, { right: 'call', strike: 0, quantity: shares.div(multiplier).toNumber() }]
    : [...legs];
  const { worst } = comboShape(all);
  if (worst === undefined) return undefined;
  const perSet = Decimal.max(worst.neg(), 0)
    .plus(Decimal.max(options.debit ?? 0, 0))
    .times(multiplier);
  return perSet.times(options.sets ?? 1);
}
