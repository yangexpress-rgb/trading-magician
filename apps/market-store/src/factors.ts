import { createHash } from 'node:crypto';
import Decimal from 'decimal.js';

/**
 * Adjustment factors from raw bars and corporate actions (ADR 0223, decision
 * 3: raw first, adjusted series computed). Full precision (Decimal, 40
 * significant digits); rounding happens only when a bar is shown in the
 * vendor's shape (`adjust.ts`).
 *
 * One factor row per ex-date. Its multipliers apply to every bar strictly
 * before the ex-date:
 *
 * - split_ratio: old_rate / new_rate (a 10-for-1 split is 0.1); a stock
 *   dividend of r is 1 / (1 + r). Volume is divided by it.
 * - dividend_factor: 1 − cash / previous close (the raw close of the last
 *   session before the ex-date, put on the ex-date's share basis when a split
 *   goes ex the same day). Cash dividends of the same ex-date are summed.
 * - spinoff_factor: 1 − (new_rate / source_rate) × the spun-off company's
 *   raw close on the ex-date / previous close.
 *
 * Where that is not what Alpaca did to its own bars, the factor is the one Alpaca applied, read
 * off its adjusted bars (`served.ts`, status `vendor_adjusted`): an event with no usable price (no
 * close of the spun-off company, a dividend not below the close before), one Alpaca priced
 * otherwise or never applied, and one its list lacks. An event without a price that no served bar
 * tells anything about is `unpriced` and its factor stays 1.
 *
 * Cumulative multipliers for a day d are the product over every ex-date
 * after d: `split` uses split ratios only; `all` uses all three, matching
 * Alpaca's adjustment=split and adjustment=all (the app's split_only and
 * split_and_dividend).
 */

// Plain digits always (no exponent form), so stored numerics read back as the same text.
const D = Decimal.clone({
  precision: 40,
  rounding: Decimal.ROUND_HALF_UP,
  toExpNeg: -1_000,
  toExpPos: 1_000,
});
type Dec = InstanceType<typeof D>;
const ONE = new D(1);

export type ActionKind =
  | 'forward_split'
  | 'reverse_split'
  | 'unit_split'
  | 'stock_dividend'
  | 'cash_dividend'
  | 'spin_off'
  | 'name_change'
  | 'cash_merger'
  | 'stock_merger'
  | 'stock_and_cash_merger'
  | 'redemption'
  | 'worthless_removal'
  | 'rights_distribution';

export interface FactorAction {
  id: string;
  kind: ActionKind;
  exDate: string | null;
  oldRate: string | null;
  newRate: string | null;
  cashRate: string | null;
  /** Spin-offs: the spun-off company's raw close on the ex-date, when the store holds it. */
  childClose?: string | null;
}

export interface RawClose {
  day: string;
  c: string;
}

/**
 * `vendor_adjusted`: derived from the vendor's adjusted series, not from a price (N838). `ok`:
 * worked out from the action and raw prices.
 */
/**
 * The day Alpaca counts corporate actions up to at a moment (N926): the date in UTC. From 7 or 8 pm
 * New York its adjusted bars already have the next day's dividends and splits taken off, so the
 * night before an ex-date the factors must too, or every bar of the stock differs from Alpaca's.
 * Trading days, tickers and expiries stay on New York's date.
 */
export const feedDay = (now: Date): string => now.toISOString().slice(0, 10);

export type FactorStatus = 'ok' | 'vendor_adjusted' | 'unpriced' | 'pending';

/** What Alpaca's adjusted bars say about one ex-date, where it is not what the arithmetic says. */
export interface ServedMove {
  split?: Dec;
  /** Dividends and spin-offs together. */
  rest?: Dec;
  /** The bars bear out the row's factor, also one that has no price of its own. */
  checked?: boolean;
}

export interface FactorRow {
  exDate: string;
  splitRatio: string;
  dividendFactor: string;
  spinoffFactor: string;
  /** Cumulative split multiplier for bars before this ex-date (pending rows excluded). */
  cumSplit: string;
  cumAll: string;
  cashAmount: string | null;
  prevClose: string | null;
  status: FactorStatus;
  actionIds: string[];
}

const dec = (v: string | null | undefined): Dec | null => {
  if (v === null || v === undefined || v === '') return null;
  const d = new D(v);
  return d.isFinite() ? d : null;
};

/** Kinds that move the price series. */
const PRICE_KINDS = new Set<ActionKind>([
  'forward_split',
  'reverse_split',
  'stock_dividend',
  'cash_dividend',
  'spin_off',
]);

export function isPriceAction(kind: ActionKind): boolean {
  return PRICE_KINDS.has(kind);
}

/** The latest raw close strictly before `day` (closes sorted ascending). */
function closeBefore(closes: readonly RawClose[], day: string): RawClose | undefined {
  let lo = 0;
  let hi = closes.length - 1;
  let found: RawClose | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = closes[mid];
    if (!c) break;
    if (c.day < day) {
      found = c;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/**
 * A served factor split over the row: with a spin-off the dividend keeps its own factor and the
 * rest is the spin-off's, unless that would be a gain.
 */
function servedParts(rest: Dec, dividend: Dec, spinoff: boolean): { dv: Dec; sp: Dec } {
  const own = rest.div(dividend);
  return spinoff && own.lte(1) ? { dv: dividend, sp: own } : { dv: rest, sp: ONE };
}

/**
 * The factor rows of one instrument. `asOf` is the last day whose actions
 * count (an ex-date after it is `pending` and leaves the cumulative
 * multipliers alone, as the vendor applies an action only once it is ex).
 * `served` holds what Alpaca's adjusted bars say, by ex-date. It wins over the
 * arithmetic, and a date without an action gets a row of its own.
 */
export function computeFactors(
  closes: readonly RawClose[],
  actions: readonly FactorAction[],
  asOf: string,
  served: ReadonlyMap<string, ServedMove> = new Map(),
): FactorRow[] {
  const sorted = [...closes].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const byDate = new Map<string, FactorAction[]>();
  for (const a of actions) {
    if (!a.exDate || !isPriceAction(a.kind)) continue;
    byDate.set(a.exDate, [...(byDate.get(a.exDate) ?? []), a]);
  }
  for (const [exDate, m] of served)
    if (!byDate.has(exDate) && !(m.split ?? ONE).times(m.rest ?? ONE).eq(1)) byDate.set(exDate, []);
  const rows: (Omit<FactorRow, 'cumSplit' | 'cumAll'> & {
    s: Dec;
    dv: Dec;
    sp: Dec;
  })[] = [];
  for (const [exDate, list] of [...byDate.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    let split = ONE;
    let cash = new D(0);
    let hasCash = false;
    let status: FactorStatus = exDate > asOf ? 'pending' : 'ok';
    const spinoffs: FactorAction[] = [];
    for (const a of list) {
      if (a.kind === 'forward_split' || a.kind === 'reverse_split') {
        const oldRate = dec(a.oldRate);
        const newRate = dec(a.newRate);
        if (oldRate && newRate && !newRate.isZero()) split = split.times(oldRate.div(newRate));
      } else if (a.kind === 'stock_dividend') {
        const r = dec(a.cashRate) ?? dec(a.newRate);
        if (r && r.gt(0)) split = split.div(ONE.plus(r));
      } else if (a.kind === 'cash_dividend') {
        const r = dec(a.cashRate);
        if (r && r.gt(0)) {
          cash = cash.plus(r);
          hasCash = true;
        }
      } else if (a.kind === 'spin_off') spinoffs.push(a);
    }
    const move = served.get(exDate);
    if (move?.split) split = move.split;
    const before = closeBefore(sorted, exDate);
    // The previous close on the ex-date's share basis.
    const prev = before ? new D(before.c).times(split) : null;
    let dv = ONE;
    if (hasCash) {
      if (prev && prev.gt(cash)) dv = ONE.minus(cash.div(prev));
      else if (status === 'ok') status = 'unpriced';
    }
    let sp = ONE;
    for (const s of spinoffs) {
      const child = dec(s.childClose ?? null);
      const source = dec(s.oldRate);
      const got = dec(s.newRate);
      if (child && source && got && !source.isZero() && prev && prev.gt(0)) {
        const value = got.div(source).times(child);
        if (value.lt(prev)) sp = sp.times(ONE.minus(value.div(prev)));
        else if (status === 'ok') status = 'unpriced';
      } else if (status === 'ok') status = 'unpriced';
    }
    if (move?.rest) ({ dv, sp } = servedParts(move.rest, dv, spinoffs.length > 0));
    if (status !== 'pending' && (move?.split || move?.rest)) status = 'vendor_adjusted';
    if (status === 'unpriced' && move?.checked) status = 'vendor_adjusted';
    rows.push({
      exDate,
      s: split,
      dv,
      sp,
      splitRatio: split.toString(),
      dividendFactor: dv.toString(),
      spinoffFactor: sp.toString(),
      cashAmount: hasCash ? cash.toString() : null,
      prevClose: before ? before.c : null,
      status,
      actionIds: list.map((a) => a.id).sort(),
    });
  }
  // Cumulative, newest ex-date first; pending rows leave the products alone.
  let cs = ONE;
  let ca = ONE;
  const out: FactorRow[] = [];
  for (const r of [...rows].reverse()) {
    if (r.status !== 'pending') {
      cs = cs.times(r.s);
      ca = ca.times(r.s).times(r.dv).times(r.sp);
    }
    out.push({
      exDate: r.exDate,
      splitRatio: r.splitRatio,
      dividendFactor: r.dividendFactor,
      spinoffFactor: r.spinoffFactor,
      cumSplit: cs.toString(),
      cumAll: ca.toString(),
      cashAmount: r.cashAmount,
      prevClose: r.prevClose,
      status: r.status,
      actionIds: r.actionIds,
    });
  }
  return out.reverse();
}

/** Event multipliers by ex-date, as the reader keeps them. */
export interface EventFactors {
  exDate: string;
  splitRatio: string;
  dividendFactor: string;
  spinoffFactor: string;
  status: FactorStatus;
}

/** What a day's bars are multiplied by. */
export interface Multiplier {
  split: Dec;
  all: Dec;
  /**
   * The shares one share became, as Alpaca works it out (N859): each split's own ratio in binary
   * floating point, multiplied together, the newest first. Null when no split follows the day, and
   * where a move read from Alpaca's bars undoes the splits after it (N870): Alpaca left those bars
   * as they were, so they keep their own decimals. Splits that Alpaca did apply and that happen to
   * cancel each other out leave a number, and rounded prices.
   */
  shares: number | null;
}

/**
 * Cumulative multipliers for each bar day from per-event factors, counting
 * only ex-dates on or before `asOf`. Returns per-day [split, all] multipliers.
 */
export function multipliers(
  days: readonly string[],
  events: readonly EventFactors[],
  asOf: string,
): Multiplier[] {
  const live = events
    .filter((e) => e.exDate <= asOf && e.status !== 'pending')
    .sort((a, b) => (a.exDate < b.exDate ? -1 : 1));
  // Suffix products: suffix[i] = product over live[i..], built newest first.
  const sSplit: Dec[] = [ONE];
  const sAll: Dec[] = [ONE];
  const sShares: (number | null)[] = [null];
  // Whether a split so far was read from Alpaca's bars (either of two on one day may come first).
  let read = false;
  for (const e of [...live].reverse()) {
    const s = new D(e.splitRatio);
    const shares = sShares[0] ?? null;
    const split = (sSplit[0] ?? ONE).times(s);
    read ||= e.status === 'vendor_adjusted' && !s.eq(1);
    const undone = read && split.eq(1);
    if (undone) read = false;
    sShares.unshift(s.eq(1) ? shares : undone ? null : (shares ?? 1) * ONE.div(s).toNumber());
    sSplit.unshift(split);
    sAll.unshift(
      (sAll[0] ?? ONE).times(s).times(new D(e.dividendFactor)).times(new D(e.spinoffFactor)),
    );
  }
  // For each day, the first ex-date strictly after it.
  return days.map((day) => {
    let lo = 0;
    let hi = live.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((live[mid]?.exDate ?? '') > day) hi = mid;
      else lo = mid + 1;
    }
    return { split: sSplit[lo] ?? ONE, all: sAll[lo] ?? ONE, shares: sShares[lo] ?? null };
  });
}

/** A factor set's identity: equal digests mean nothing changed. */
export function factorDigest(rows: readonly FactorRow[]): string {
  const key = rows.map((r) => [
    r.exDate,
    r.splitRatio,
    r.dividendFactor,
    r.spinoffFactor,
    r.status,
    r.actionIds.join(','),
  ]);
  return createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 32);
}

/** What changed between two factor sets: ex-dates added, removed or changed, and the first day moved. */
export function factorChanges(
  before: readonly FactorRow[],
  after: readonly FactorRow[],
): { added: string[]; removed: string[]; changed: string[]; affectsBefore: string | null } {
  const b = new Map(before.map((r) => [r.exDate, r]));
  const a = new Map(after.map((r) => [r.exDate, r]));
  const same = (x: FactorRow, y: FactorRow) =>
    x.splitRatio === y.splitRatio &&
    x.dividendFactor === y.dividendFactor &&
    x.spinoffFactor === y.spinoffFactor &&
    x.status === y.status;
  const added = [...a.keys()].filter((d) => !b.has(d)).sort();
  const removed = [...b.keys()].filter((d) => !a.has(d)).sort();
  const changed = [...a.entries()]
    .filter(([d, row]) => {
      const old = b.get(d);
      return old !== undefined && !same(old, row);
    })
    .map(([d]) => d)
    .sort();
  // Every bar strictly before the latest touched ex-date moves.
  const touched = [...added, ...removed, ...changed].sort();
  return { added, removed, changed, affectsBefore: touched.at(-1) ?? null };
}

export { D as FactorDecimal };
