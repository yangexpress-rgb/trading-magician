import {
  appDelta,
  chooseExpiry,
  chooseExpiryOrder,
  OPTIONS_BACKTEST_LABEL,
  optionFillPrice,
  optionExitReason,
  nyDate,
  resolveContract,
  usableContracts,
  type Bar,
  type ContractListEntry,
  type ExitRule,
  type OptionExitReason,
  type PlannedOrder,
} from '@tm/domain';
import Decimal from 'decimal.js';
import type { InstrumentRef } from './data';

/**
 * Options in back tests (options brief v0.2 §11, ADR 0123). A strategy whose
 * legs trade options is tested on Alpaca's contract list (active and expired)
 * and each contract's daily trade bars, which Alpaca has from February 2024.
 *
 * - Point in time (A9): on a decision date the resolver sees only contracts
 *   that had traded by then (their first bar on or before it) and expire after
 *   it. A contract's later bars, and contracts listed later, change nothing.
 * - Fills: the contract's next daily bar open, standing in for the mid, ± the
 *   slippage percent of premium (`OPTIONS_FILL_SLIPPAGE_PCT`, default 5%).
 * - Expiry day: whatever is still held closes at that day's close (− slippage);
 *   with no trade that day it settles at its intrinsic value on the
 *   underlying's close: 0 is "Expired worthless", more is "Exercised".
 *
 * Results say they are priced from trade prices, not quotes. Nothing here runs
 * for a strategy without options legs.
 */
export interface OptionsBacktestData {
  /** Every contract of each underlying, active and expired, by underlying instrument id. */
  contracts: ReadonlyMap<string, readonly ContractListEntry[]>;
  /** Daily trade bars of the contracts loaded so far, by OCC symbol, oldest first. */
  bars: ReadonlyMap<string, readonly Bar[]>;
  /** Fill slippage, percent of premium. */
  slippagePct: string;
  /** N664: bars open at the first 30 minutes' trade VWAP (the run's assumptions say so). */
  openingVwap?: boolean;
}

/** N664: the assumption line of a run whose options filled at the first 30 minutes' trades. */
export const OPTIONS_OPENING_VWAP_ASSUMPTION =
  "Options fill at the volume-weighted price of each contract's trades in the first 30 minutes after the open, plus or minus the options slippage; a contract with no trade then does not fill that day (trade prices, not quotes)";

export { OPTIONS_BACKTEST_LABEL };

/** A contract's instrument id inside a back test. */
export const optionInstrumentId = (symbol: string) => `option:${symbol}`;

export function contractRef(underlyingId: string, c: ContractListEntry): InstrumentRef {
  return {
    symbol: c.symbol,
    assetClass: 'option',
    lotSize: '1',
    multiplier: c.multiplier,
    option: { underlyingId, right: c.right, strike: c.strike, expiry: c.expiry },
  };
}

export type OptionPick =
  | {
      ok: true;
      contract: ContractListEntry;
      /**
       * E1 (N703): the delta the delta rule read for the picked contract, from its close
       * on or before the decision date; absent when the leg's strike rule isn't delta.
       */
      delta?: number | null;
    }
  | { ok: false; code: 'option_contract'; message: string }
  /** The picked contract's bars aren't loaded yet: the loader fetches them and runs again. */
  | {
      ok: false;
      code: 'option_bars_needed';
      symbol: string;
      /** The delta rule's other candidates whose bars are needed too (Phase O2). */
      more?: string[] | undefined;
      message: string;
    };

/** N931: the Assumptions line when any options leg skips expiries with no open interest yet. */
export const SKIP_NO_OPEN_INTEREST_ASSUMPTION =
  'An expiry none of whose contracts of the leg’s right traded on any day before the decision day counts as having no open interest yet and is skipped, as the leg’s expiry rule asks';

export function skipNoOpenInterestAssumptions(def: {
  entry: { orders: readonly PlannedOrder[] };
}): string[] {
  return def.entry.orders.some((o) => o.option?.expiryRule.skipNoOpenInterest)
    ? [SKIP_NO_OPEN_INTEREST_ASSUMPTION]
    : [];
}

/** N931: contracts asked for at a time when telling whether an expiry has traded yet. */
const SKIP_CHECK_BATCH = 10;

/**
 * The contract an Entry leg buys on `decisionDate` (§6.1), as it was known
 * then: a contract whose bars are loaded counts as listed from its first bar,
 * and a pick whose bars aren't loaded yet is reported, never guessed.
 */
export function pickContract(
  data: OptionsBacktestData,
  order: PlannedOrder,
  underlying: { symbol: string; price: Decimal },
  decisionDate: string,
  /** A combo's shared expiry, chosen by its first leg (Phase O2). */
  expiry?: string,
  /** The Wheel's cost floor (N404): a sold call's strike is never below it. */
  strikeFloor?: Decimal,
): OptionPick {
  const spec = order.option;
  if (!spec) return { ok: false, code: 'option_contract', message: 'Not an options leg' };
  const listed = data.contracts.get(order.instrumentId) ?? [];
  // N931: the rule's skip of expiries with no open interest yet, read point in
  // time from the bars: open interest counts contracts open after a session,
  // so an expiry has none on the decision day when none of its contracts of
  // this right traded on any earlier day. Unknown contracts are loaded first.
  let all = listed;
  if (spec.expiryRule.skipNoOpenInterest && expiry === undefined) {
    const usable = usableContracts(listed, spec.right, decisionDate);
    const tradedBefore = (c: ContractListEntry) => {
      const bars = data.bars.get(c.symbol);
      if (!bars) return undefined;
      const first = bars[0]?.start.slice(0, 10);
      return first !== undefined && first < decisionDate;
    };
    // Ask for the bars that settle the nearest still-open question first.
    const order1 = chooseExpiryOrder(spec, usable, decisionDate).map((e) => e.expiry);
    const skip = new Set<string>();
    for (const e of order1) {
      const on = usable.filter((c) => c.expiry === e);
      if (on.some((c) => tradedBefore(c) === true)) break;
      const unknown = on.filter((c) => tradedBefore(c) === undefined);
      if (unknown.length > 0) {
        const near = [...unknown].sort((a, b) =>
          new Decimal(a.strike)
            .minus(underlying.price)
            .abs()
            .cmp(new Decimal(b.strike).minus(underlying.price).abs()),
        );
        const [first, ...more] = near.slice(0, SKIP_CHECK_BATCH).map((c) => c.symbol);
        if (first)
          return {
            ok: false,
            code: 'option_bars_needed',
            symbol: first,
            more,
            message: `Bars for ${near.length} contracts on ${e} are not loaded`,
          };
      }
      skip.add(e);
    }
    if (skip.size > 0) all = listed.filter((c) => !skip.has(c.expiry));
  }
  // Phase O2, the delta rule: each candidate's delta from its own close on or
  // before the decision date (the app's Black-Scholes delta; a back test has
  // no broker Greeks). Candidates whose bars aren't loaded are asked for first.
  let deltaOf: ((c: ContractListEntry) => number | undefined) | undefined;
  if (spec.strikeRule.type === 'delta') {
    const usable = usableContracts(all, spec.right, decisionDate);
    const chosen = chooseExpiry(spec, usable, decisionDate, expiry);
    const candidates = chosen ? usable.filter((c) => c.expiry === chosen.expiry) : [];
    const missing = candidates.filter((c) => !data.bars.has(c.symbol)).map((c) => c.symbol);
    const [first, ...more] = missing;
    if (first)
      return {
        ok: false,
        code: 'option_bars_needed',
        symbol: first,
        more,
        message: `Bars for ${missing.length} contracts are not loaded`,
      };
    deltaOf = (c) => {
      const bars = data.bars.get(c.symbol) ?? [];
      let close: Decimal | undefined;
      for (const b of bars) if (b.start.slice(0, 10) <= decisionDate) close = b.close;
      if (!close) return undefined;
      return appDelta({
        right: c.right,
        strike: c.strike,
        expiry: c.expiry,
        decisionDate,
        price: close,
        underlyingPrice: underlying.price,
      });
    };
  }
  const excluded = new Set<string>();
  // Each round drops a pick that had not traded yet; a handful always settles it.
  for (let round = 0; round < 50; round++) {
    const list = all.filter((c) => !excluded.has(c.symbol));
    const r = resolveContract({
      // N931: the skip is already applied above, from the bars.
      spec: { ...spec, expiryRule: { ...spec.expiryRule, skipNoOpenInterest: false } },
      underlying: underlying.symbol,
      underlyingPrice: underlying.price,
      decisionDate,
      list,
      expiry,
      deltaOf,
      strikeFloor,
    });
    if (!r.ok) return { ok: false, code: 'option_contract', message: r.message };
    const bars = data.bars.get(r.contract.symbol);
    if (!bars)
      return {
        ok: false,
        code: 'option_bars_needed',
        symbol: r.contract.symbol,
        message: `Bars for ${r.contract.symbol} are not loaded`,
      };
    const first = bars[0]?.start.slice(0, 10);
    if (first !== undefined && first <= decisionDate)
      return {
        ok: true,
        contract: r.contract,
        ...(deltaOf ? { delta: deltaOf(r.contract) ?? null } : {}),
      };
    excluded.add(r.contract.symbol);
  }
  return {
    ok: false,
    code: 'option_contract',
    message: `No contract near the target had traded by ${decisionDate}`,
  };
}

/**
 * The contract a cycle holds for an Exit leg: its Entry's underlying and
 * right (§5.2), and for a combo (Phase O2) the side it undoes: a sell closes
 * a long contract, a buy to cover a short one. Contracts another Exit leg of
 * this round already closes are passed over.
 */
export function heldOption(
  positions: ReadonlyMap<string, { quantity: Decimal }>,
  instruments: ReadonlyMap<string, InstrumentRef>,
  order: PlannedOrder,
  taken: ReadonlySet<string> = new Set(),
): string | undefined {
  for (const [id, p] of positions) {
    if (p.quantity.isZero() || taken.has(id)) continue;
    if (order.side === 'sell' && p.quantity.lt(0)) continue;
    if (order.side === 'buy_to_cover' && p.quantity.gt(0)) continue;
    const o = instruments.get(id)?.option;
    if (o && o.underlyingId === order.instrumentId && o.right === order.option?.right) return id;
  }
  return undefined;
}

/** §8.4 on a back test's bar: premium paid per share and the contract's close now. */
export function optionExitOf(
  rules: readonly ExitRule[] | undefined,
  held: {
    expiry: string;
    premiumPaid: Decimal;
    close: Decimal | undefined;
    /** A combo's legs (Phase O2): its target reads the combo whole. */
    right?: 'call' | 'put' | undefined;
    strike?: string | undefined;
    quantity?: Decimal | undefined;
  }[],
  today: string,
): OptionExitReason | undefined {
  return optionExitReason(
    rules,
    held.map((h) => ({
      premiumPaid: h.premiumPaid,
      premiumNow: h.close,
      expiry: h.expiry,
      ...(h.quantity !== undefined
        ? { right: h.right, strike: h.strike, quantity: h.quantity }
        : {}),
    })),
    today,
  );
}

/** A contract's value at expiry per share: what it is in the money by on the underlying's close. */
export function intrinsicValue(
  option: { right: 'call' | 'put'; strike: string },
  underlyingClose: Decimal,
): Decimal {
  const k = new Decimal(option.strike);
  const v = option.right === 'call' ? underlyingClose.minus(k) : k.minus(underlyingClose);
  return Decimal.max(v, 0);
}

/**
 * N786 (spec Dec 18 P2-7): back test option fill sanity. A back test has no
 * historical bid and ask, only trades, so a fill is checked against the day's
 * trade range (with the run's slippage applied to its ends) and against the
 * contract's intrinsic value on the underlying's price then, and capped at
 * what the contract can be worth at all (a call at most the underlying, a put
 * at most its strike). A fill outside is moved to the nearest possible price
 * and counted, so an impossible credit never reaches the results.
 */
export type OptionFillProblem = 'above_range' | 'below_range' | 'below_intrinsic' | 'above_max';

export function checkOptionFill(input: {
  price: Decimal;
  direction: 'buy' | 'sell';
  slippagePct: Decimal.Value;
  bar: { low: Decimal; high: Decimal };
  option: { right: 'call' | 'put'; strike: string };
  underlying?: Decimal | undefined;
}): { price: Decimal; problem?: OptionFillProblem } {
  const { price, direction, slippagePct, bar, option, underlying } = input;
  const lo = optionFillPrice(bar.low, direction, slippagePct);
  const hi = optionFillPrice(bar.high, direction, slippagePct);
  const cap = option.right === 'call' ? underlying : new Decimal(option.strike);
  const floor = underlying ? intrinsicValue(option, underlying) : undefined;
  // A cent either way is rounding, not a problem.
  const CENT = new Decimal('0.01');
  if (cap && price.gt(cap.plus(CENT))) return { price: cap, problem: 'above_max' };
  if (floor && floor.gt(0) && price.lt(floor.minus(CENT)))
    return { price: Decimal.min(floor, cap ?? floor), problem: 'below_intrinsic' };
  if (bar.high.gt(0) && price.gt(hi.plus(CENT))) return { price: hi, problem: 'above_range' };
  if (bar.low.gt(0) && price.lt(lo.minus(CENT))) return { price: lo, problem: 'below_range' };
  return { price };
}

/** The warning an options back test carries when fills were moved (N786). */
export const OPTION_FILL_ADJUSTED_CODE = 'option_fill_adjusted';
export const optionFillAdjustedText = (problems: ReadonlyMap<OptionFillProblem, number>) => {
  const words: Record<OptionFillProblem, string> = {
    above_range: "above the day's trade range",
    below_range: "below the day's trade range",
    below_intrinsic: 'below intrinsic value',
    above_max: 'above what the contract can be worth',
  };
  const parts = [...problems].map(([p, n]) => `${n} ${words[p]}`);
  return `Option fills were moved to the nearest possible price: ${parts.join(', ')}`;
};

/** Converts Alpaca's daily option bars (t, o, h, l, c, v) to engine bars on the NYSE day. */
/** Shown on an options back test whose fills use the first 30 minutes' trades (N664). */
export const OPTIONS_OPENING_VWAP_WARNING =
  "Options fill at the volume-weighted price of each contract's trades in the first 30 minutes after the open (OPRA); a contract with no trade then doesn't fill that day and its order waits";

export function optionDailyBars(
  rows: readonly { t: string; o: number; h: number; l: number; c: number; v: number }[],
  sessionOf: (date: string) => { open: string; close: string } | undefined,
  /**
   * N664 (ADR 0183): the first 30 minutes' trade VWAP by date. When given, a
   * day's open is that price, and a day without one is marked not fillable.
   */
  openingVwap?: ReadonlyMap<string, number>,
): Bar[] {
  const out: Bar[] = [];
  for (const r of rows) {
    // Alpaca stamps a daily bar at midnight New York time; noon is safely inside the day.
    const date = nyDate(new Date(Date.parse(r.t) + 12 * 3_600_000));
    const s = sessionOf(date);
    if (!s) continue;
    const early = openingVwap?.get(date);
    const open = early ?? r.o;
    out.push({
      start: s.open,
      end: s.close,
      open: new Decimal(open),
      high: new Decimal(Math.max(r.h, open)),
      low: new Decimal(Math.min(r.l, open)),
      close: new Decimal(r.c),
      volume: new Decimal(r.v),
      ...(openingVwap && early === undefined ? { openTraded: false } : {}),
    });
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}
