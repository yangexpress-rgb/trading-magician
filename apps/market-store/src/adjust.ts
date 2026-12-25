import Decimal from 'decimal.js';
import { FactorDecimal, multipliers, type EventFactors } from './factors';
import { must } from './util';

/**
 * Adjusted daily bars computed from raw bars and factors, in the vendor's own
 * JSON shape (`c, h, l, n, o, t, v, vw`, Alpaca's key order), so the app's
 * Alpaca code path turns them into the app's bars exactly as it does Alpaca's
 * answer (`read.ts`).
 */

export type Adjustment = 'raw' | 'split' | 'all';

export interface StoredBar {
  day: string;
  t: string;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string;
  n: string | null;
  vw: string | null;
}

/** A bar as Alpaca's bars endpoint returns it. Key order matters: digests read the JSON. */
export interface VendorBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  /** Absent (undefined, so JSON leaves it out) when the vendor sent none. */
  n: number | undefined;
  vw: number | undefined;
}

export interface Rounding {
  /** Decimal places of adjusted prices; null keeps full precision. */
  priceDecimals: number | null;
  /** Round adjusted volume to whole shares. */
  roundVolume: boolean;
  /** Decimal.js rounding mode; half-up unless `compare` shows otherwise. */
  mode?: Decimal.Rounding;
  /** Prices as Alpaca itself rounds them (`alpacaPrice`); `priceDecimals` and `mode` are not used. */
  asAlpaca?: boolean;
}

/**
 * An adjusted price as Alpaca serves it (N843). Its rule is not published; this one was measured on
 * its own adjusted bars on 2026-12-25 (SNDK, NFLX and GME before their splits, SPY before its
 * dividends). A price from $10 up has two decimals, one from $1 three and one below $1 four.
 *
 * A split often leaves an exact half cent, and Alpaca works those out in binary floating point:
 * raw ÷ the shares one became, × 100, rounded, ÷ 100. Most go up; some fall just short and go down
 * (1208.55 / 10 is 120.85, not 120.86). So this is plain arithmetic on purpose: decimal arithmetic
 * gives the other cent.
 */
export function alpacaPrice(raw: number, split: Decimal, all: Decimal): number {
  const x = all.eq(split)
    ? raw / new FactorDecimal(1).div(split).toNumber()
    : new FactorDecimal(raw).times(all).toNumber();
  const unit = x >= 10 ? 100 : x >= 1 ? 1_000 : 10_000;
  return Math.round(x * unit) / unit;
}

const num = (s: string) => Number(s);

/**
 * A stored bar in Alpaca's JSON: keys in the order Alpaca's bars endpoint writes them
 * (alphabetical: c, h, l, n, o, t, v, vw), because the app's data version digests each bar's
 * JSON text (N823).
 */
export function rawToVendor(b: StoredBar): VendorBar {
  return {
    c: num(b.c),
    h: num(b.h),
    l: num(b.l),
    n: b.n === null ? undefined : num(b.n),
    o: num(b.o),
    t: b.t,
    v: num(b.v),
    vw: b.vw === null ? undefined : num(b.vw),
  };
}

/**
 * Bars on the given adjustment. Raw bars are returned with the vendor's own
 * numbers untouched; adjusted ones are raw × multiplier, rounded per `rounding`. As Alpaca
 * rounds (`asAlpaca`), a bar that no event changes keeps the vendor's own decimals.
 */
export function adjustBars(
  bars: readonly StoredBar[],
  events: readonly EventFactors[],
  adjustment: Adjustment,
  asOf: string,
  rounding: Rounding,
): VendorBar[] {
  if (adjustment === 'raw') return bars.map(rawToVendor);
  const mults = multipliers(
    bars.map((b) => b.day),
    events,
    asOf,
  );
  const mode = rounding.mode ?? Decimal.ROUND_HALF_UP;
  const price = (s: string, m: Decimal, split: Decimal) => {
    if (rounding.asAlpaca) return m.eq(1) ? num(s) : alpacaPrice(num(s), split, m);
    const v = new FactorDecimal(s).times(m);
    return rounding.priceDecimals === null
      ? v.toNumber()
      : v.toDecimalPlaces(rounding.priceDecimals, mode).toNumber();
  };
  return bars.map((b, i) => {
    const { split, all } = must(mults[i], 'multiplier');
    const m = adjustment === 'split' ? split : all;
    // Volume follows share counts: splits only, whatever the price adjustment.
    const vol = new FactorDecimal(b.v).div(split);
    return {
      c: price(b.c, m, split),
      h: price(b.h, m, split),
      l: price(b.l, m, split),
      n: b.n === null ? undefined : num(b.n),
      o: price(b.o, m, split),
      t: b.t,
      v: rounding.roundVolume ? vol.toDecimalPlaces(0, mode).toNumber() : vol.toNumber(),
      vw: b.vw === null ? undefined : price(b.vw, m, split),
    };
  });
}
