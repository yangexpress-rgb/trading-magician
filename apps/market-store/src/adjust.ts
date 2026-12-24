import Decimal from 'decimal.js';
import { FactorDecimal, multipliers, type EventFactors } from './factors';
import { must } from './util';

/**
 * Adjusted daily bars computed from raw bars and factors, in the vendor's own
 * JSON shape (`t, o, h, l, c, v, n, vw`, Alpaca's key order), so the app's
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
}

const num = (s: string) => Number(s);

export function rawToVendor(b: StoredBar): VendorBar {
  return {
    t: b.t,
    o: num(b.o),
    h: num(b.h),
    l: num(b.l),
    c: num(b.c),
    v: num(b.v),
    n: b.n === null ? undefined : num(b.n),
    vw: b.vw === null ? undefined : num(b.vw),
  };
}

/**
 * Bars on the given adjustment. Raw bars are returned with the vendor's own
 * numbers untouched; adjusted ones are raw × multiplier, rounded per `rounding`.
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
  const price = (s: string, m: Decimal) => {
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
      t: b.t,
      o: price(b.o, m),
      h: price(b.h, m),
      l: price(b.l, m),
      c: price(b.c, m),
      v: rounding.roundVolume ? vol.toDecimalPlaces(0, mode).toNumber() : vol.toNumber(),
      n: b.n === null ? undefined : num(b.n),
      vw: b.vw === null ? undefined : price(b.vw, m),
    };
  });
}
