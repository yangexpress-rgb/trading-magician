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
  /** Prices and volume as Alpaca itself rounds them (`alpacaPrice`); `priceDecimals` and `mode` are not used. */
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
 *
 * `shares` is what one share became over all later splits (`Multiplier.shares`, N859): Alpaca
 * multiplies the splits' ratios in floating point as well, and divides once. After two 1-for-5
 * reverse splits that is 0.2 × 0.2 = 0.04000000000000001, and 34.375 is 859.37, not 859.38.
 *
 * Dividends are divided out the same way (N865). Measured on 9.2 million daily bars on 2026-12-25:
 * multiplying by the factor in decimals left seven prices of AKR, FBRT and MIDD one unit too high,
 * dividing leaves none of them and makes no other price wrong.
 */
export function alpacaPrice(
  raw: number,
  split: Decimal,
  all: Decimal,
  shares: number | null = null,
): number {
  const x = all.eq(split)
    ? raw / (shares ?? new FactorDecimal(1).div(split).toNumber())
    : raw / new FactorDecimal(1).div(all).toNumber();
  const unit = x >= 10 ? 100 : x >= 1 ? 1_000 : 10_000;
  return Math.round(x * unit) / unit;
}

/**
 * An adjusted volume as Alpaca serves it (N852): whole shares, the fraction cut off. Measured on
 * the wide checks of 2026-12-25: every daily volume that rounding gave wrong was one share too many
 * (3-for-2, 5-for-4 and reverse splits), every 5-minute one up to four too many, as the fraction is
 * cut off each minute (`minuteShares`). A ratio such as 1/3 leaves the last digits short of a whole
 * share, hence the millionth.
 */
export const wholeShares = (v: Decimal) => v.plus('0.000001').floor();

/**
 * The adjusted volume of bars built from 1-minute bars, by the bar's start, for the days where
 * cutting off each minute's fraction makes a difference: not where one share became a whole number.
 */
export function minuteShares(
  minutes: readonly { ts: number; v: string }[],
  size: number,
  splitOn: (ts: number) => Decimal,
): Map<number, number> {
  const out = new Map<number, number>();
  let current = -1;
  let split = new FactorDecimal(1);
  let whole = true;
  for (const m of minutes) {
    // A split ratio changes between sessions, never within a UTC hour.
    const hour = Math.floor(m.ts / 3_600_000);
    if (hour !== current) {
      current = hour;
      split = splitOn(m.ts);
      whole = new FactorDecimal(1).div(split).toDecimalPlaces(12).isInteger();
    }
    if (whole) continue;
    const start = Math.floor(m.ts / size) * size;
    const v = wholeShares(new FactorDecimal(m.v).div(split)).toNumber();
    out.set(start, (out.get(start) ?? 0) + v);
  }
  return out;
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
  const price = (s: string, m: Decimal, split: Decimal, shares: number | null) => {
    // Splits that cancel each other out still make a bar an adjusted one (N859).
    if (rounding.asAlpaca)
      return m.eq(1) && shares === null ? num(s) : alpacaPrice(num(s), split, m, shares);
    const v = new FactorDecimal(s).times(m);
    return rounding.priceDecimals === null
      ? v.toNumber()
      : v.toDecimalPlaces(rounding.priceDecimals, mode).toNumber();
  };
  return bars.map((b, i) => {
    const { split, all, shares } = must(mults[i], 'multiplier');
    const m = adjustment === 'split' ? split : all;
    // Volume follows share counts: splits only, whatever the price adjustment.
    const vol = new FactorDecimal(b.v).div(split);
    const whole = () => (rounding.asAlpaca ? wholeShares(vol) : vol.toDecimalPlaces(0, mode));
    return {
      c: price(b.c, m, split, shares),
      h: price(b.h, m, split, shares),
      l: price(b.l, m, split, shares),
      n: b.n === null ? undefined : num(b.n),
      o: price(b.o, m, split, shares),
      t: b.t,
      v: rounding.roundVolume ? whole().toNumber() : vol.toNumber(),
      vw: b.vw === null ? undefined : price(b.vw, m, split, shares),
    };
  });
}
