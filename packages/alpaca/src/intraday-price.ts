import Decimal from 'decimal.js';

/** The prices of a bar in Alpaca's shape; `vw` may be absent. */
interface BarPrices {
  o: number;
  h: number;
  l: number;
  c: number;
  vw: number | undefined;
}

/**
 * An adjusted intraday bar's prices as Alpaca serves them (N836): a price a split or dividend
 * changes is in whole cents, one that nothing changes keeps its own decimals.
 *
 * Measured on SPY's 5-minute bars on 2026-12-24, June to December 2026: all 12,336 changed prices
 * were raw × one factor rounded to the cent, and the 312 bars after the last dividend were the raw
 * bars, some with three or four decimals.
 *
 * Every back test reads its 5-minute bars through this, on Railway and on the Mac Studio. On
 * Alpaca's own bars it changes nothing; on the Studio's (raw × factor) it is where the rounding is
 * done, so one bar has one price on both. The store's rows are never rewritten.
 */
export function intradayBarAsServed<B extends BarPrices>(adjusted: B, unadjusted: BarPrices): B {
  const cents = (p: number, raw: number | undefined) =>
    p === raw ? p : new Decimal(p).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
  // The spread keeps the vendor's key order, which the data version digests (N823).
  return {
    ...adjusted,
    c: cents(adjusted.c, unadjusted.c),
    h: cents(adjusted.h, unadjusted.h),
    l: cents(adjusted.l, unadjusted.l),
    o: cents(adjusted.o, unadjusted.o),
    vw: adjusted.vw === undefined ? undefined : cents(adjusted.vw, unadjusted.vw),
  };
}
