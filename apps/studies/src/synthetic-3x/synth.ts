import { DEFINITIONS, type FundName } from './definitions';

/** A daily series: sessions in order, one value each. */
export interface Series {
  days: string[];
  values: number[];
}

const DAY_MS = 86_400_000;
const calendarDays = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS);

/**
 * The T-bill yield on each of `days`: the last DTB3 reading on or before it, as a fraction a
 * year. DTB3 is a discount rate on a 360-day year; at these levels the difference from a
 * money-market yield is a few hundredths of a point, well inside the fitted spread.
 */
export function ratesOn(days: readonly string[], dtb3: readonly (readonly [string, number])[]) {
  const out: number[] = [];
  let j = -1;
  for (const d of days) {
    while (j + 1 < dtb3.length && (dtb3[j + 1] as readonly [string, number])[0] <= d) j++;
    if (j < 0) throw new Error(`No DTB3 reading on or before ${d}`);
    out.push((dtb3[j] as readonly [string, number])[1] / 100);
  }
  return out;
}

export interface FundTerms {
  leverage: number;
  /** Yearly fee, percent. */
  feePct: number;
  /** Yearly spread over the T-bill on the financed (or, for an inverse fund, lent) amount, percent. */
  spreadPct: number;
}

/**
 * One day of a fund that resets its leverage each day: the index move times the leverage,
 * the T-bill on the cash it lends (1 - L of equity; negative, a cost, when L > 1), less the
 * spread on that amount and the fee, both accrued over the calendar days since the last session.
 */
export function fundReturn(indexReturn: number, rate: number, days: number, t: FundTerms): number {
  const financed = 1 - t.leverage;
  const yearFrac = days / 360;
  return (
    t.leverage * indexReturn +
    financed * rate * yearFrac -
    Math.abs(financed) * (t.spreadPct / 100) * yearFrac -
    (t.feePct / 100) * (days / 365)
  );
}

/**
 * A synthetic fund's closes from the index closes, starting at `start` on the first day. Build
 * it from the start of the window it is used in: SQQQ compounded from 1990 falls below a
 * billionth of its start by 2014 (as the real fund, which reverse-splits to stay tradeable).
 */
export function synthetic(
  index: Series,
  rates: readonly number[],
  t: FundTerms,
  start = 100,
): Series {
  if (rates.length !== index.days.length) throw new Error('One rate per day');
  const values = [start];
  for (let i = 1; i < index.days.length; i++) {
    const r = (index.values[i] as number) / (index.values[i - 1] as number) - 1;
    const d = calendarDays(index.days[i - 1] as string, index.days[i] as string);
    const next = (values[i - 1] as number) * (1 + fundReturn(r, rates[i - 1] as number, d, t));
    // No floor: a fund that reaches zero is a fault to see, not to hide.
    if (!(next > 0)) throw new Error(`The synthetic fund reaches zero on ${index.days[i]}`);
    values.push(next);
  }
  return { days: [...index.days], values };
}

export const termsOf = (fund: FundName, spreadPct: number): FundTerms => ({
  ...DEFINITIONS.funds[fund],
  spreadPct: fund === 'QQQ' ? 0 : spreadPct,
});

/** Daily simple returns on the days both series have, in `from`..`to`. */
export function pairedReturns(a: Series, b: Series, from: string, to: string) {
  const bAt = new Map(b.days.map((d, i) => [d, b.values[i] as number]));
  const xs: number[] = [];
  const ys: number[] = [];
  const days: string[] = [];
  let prev: { a: number; b: number } | undefined;
  a.days.forEach((d, i) => {
    const bv = bAt.get(d);
    if (bv === undefined || d < from || d > to) {
      if (d > to) prev = undefined;
      return;
    }
    const av = a.values[i] as number;
    if (prev) {
      xs.push(av / prev.a - 1);
      ys.push(bv / prev.b - 1);
      days.push(d);
    }
    prev = { a: av, b: bv };
  });
  return { days, a: xs, b: ys };
}

export function correlation(x: readonly number[], y: readonly number[]): number {
  const n = x.length;
  const mx = x.reduce((s, v) => s + v, 0) / n;
  const my = y.reduce((s, v) => s + v, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = (x[i] as number) - mx;
    const dy = (y[i] as number) - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxy / Math.sqrt(sxx * syy);
}

/** Compounded return, percent, of daily returns. */
export const compounded = (rs: readonly number[]) =>
  (rs.reduce((p, r) => p * (1 + r), 1) - 1) * 100;

/** Each calendar year's compounded return, percent, of daily returns on `days`. */
export function byYear(days: readonly string[], rs: readonly number[]): Map<string, number> {
  const groups = new Map<string, number[]>();
  days.forEach((d, i) => {
    const y = d.slice(0, 4);
    groups.set(y, [...(groups.get(y) ?? []), rs[i] as number]);
  });
  return new Map([...groups].map(([y, g]) => [y, compounded(g)]));
}

/**
 * The spread that makes the synthetic fund's compounded return over the fit years closest to
 * the real fund's, on the grid of DEFINITIONS.fit.
 */
export function fitSpread(
  fund: FundName,
  index: Series,
  rates: readonly number[],
  real: Series,
): { spreadPct: number; gapPts: number } {
  const { from, to, spreadsPct } = DEFINITIONS.fit;
  let best: { spreadPct: number; gapPts: number } = {
    spreadPct: spreadsPct.min,
    gapPts: Number.POSITIVE_INFINITY,
  };
  for (let s = spreadsPct.min; s <= spreadsPct.max + 1e-9; s += spreadsPct.step) {
    const spread = Math.round(s * 100) / 100;
    const syn = synthetic(index, rates, termsOf(fund, spread));
    const p = pairedReturns(syn, real, from, to);
    const gap = compounded(p.a) - compounded(p.b);
    if (Math.abs(gap) < Math.abs(best.gapPts)) best = { spreadPct: spread, gapPts: gap };
  }
  return best;
}
