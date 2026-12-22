import Decimal from 'decimal.js';
import { pctNumber } from '../decimals';
import { OPTIONS_DEFAULTS } from './trading';

/**
 * Options prices for orders (options trading brief v0.2 §§7.1, 8.2, 11.1;
 * ADR 0123). Entries and exits are limit orders at the quote's mid, re-priced
 * once a third of the way to the touch; no order is sent on an old quote or a
 * wide spread. The back test fills options with its own function; the equity
 * fill model is untouched.
 */

export interface OptionQuote {
  bid: Decimal.Value;
  ask: Decimal.Value;
  /** When the quote was made (ISO). */
  at: string;
}

export type QuoteRefusal = 'option_quote_missing' | 'option_quote_stale' | 'option_spread_wide';

/** Mid of a two-sided quote, or undefined when it has no usable bid and ask. */
export function quoteMid(q: Pick<OptionQuote, 'bid' | 'ask'>): Decimal | undefined {
  const bid = new Decimal(q.bid);
  const ask = new Decimal(q.ask);
  if (!bid.isFinite() || !ask.isFinite() || ask.lte(0) || bid.lt(0) || ask.lt(bid))
    return undefined;
  return bid.plus(ask).div(2);
}

/**
 * §8.2: why an options order may not go on this quote, or null when it may.
 * The age limit applies in market hours only; the spread is (ask − bid) ÷ mid.
 */
export function optionQuoteProblem(input: {
  quote: OptionQuote | undefined;
  now: Date;
  marketOpen: boolean;
  maxSpreadPct?: Decimal.Value | undefined;
  maxAgeSec?: number | undefined;
  contract: string;
}): {
  code: QuoteRefusal;
  message: string;
  /** N670: the gate's reason alone, "its spread was 38.8% of the mid (the limit is 30%)". */
  why: string;
  detail: Record<string, string>;
} | null {
  const { quote, contract } = input;
  const maxAge = input.maxAgeSec ?? OPTIONS_DEFAULTS.quoteMaxAgeSec;
  const maxSpread = new Decimal(input.maxSpreadPct ?? OPTIONS_DEFAULTS.maxSpreadPct);
  const mid = quote ? quoteMid(quote) : undefined;
  if (!quote || !mid || mid.lte(0))
    return {
      code: 'option_quote_missing',
      message: `The order for the ${contract} wasn't sent because it had no two-sided quote`,
      why: 'it had no two-sided quote',
      detail: {},
    };
  const age = Math.max(0, Math.round((input.now.getTime() - Date.parse(quote.at)) / 1000));
  if (input.marketOpen && age > maxAge)
    return {
      code: 'option_quote_stale',
      message: `The order for the ${contract} wasn't sent because its quote was ${age} seconds old (the limit is ${maxAge})`,
      why: `its quote was ${age} seconds old (the limit is ${maxAge})`,
      detail: { ageSec: String(age), limitSec: String(maxAge) },
    };
  const spreadPct = new Decimal(quote.ask).minus(quote.bid).div(mid).times(100);
  if (spreadPct.gt(maxSpread))
    return {
      code: 'option_spread_wide',
      message: `The order for the ${contract} wasn't sent because its spread was ${pctNumber(spreadPct.toNumber())}% of the mid (the limit is ${pctNumber(maxSpread.toNumber())}%)`,
      why: `its spread was ${pctNumber(spreadPct.toNumber())}% of the mid (the limit is ${pctNumber(maxSpread.toNumber())}%)`,
      detail: {
        spreadPct: spreadPct.toDecimalPlaces(2).toString(),
        limitPct: maxSpread.toString(),
      },
    };
  return null;
}

/** Options prices go in cents. A buy rounds up and a sell down only on the re-price. */
const cents = (d: Decimal, mode: Decimal.Rounding = Decimal.ROUND_HALF_UP) =>
  d.toDecimalPlaces(2, mode);

/** §7.1: the first limit, the mid, in cents. */
export const midLimit = (q: Pick<OptionQuote, 'bid' | 'ask'>) => {
  const mid = quoteMid(q);
  return mid ? cents(mid) : undefined;
};

/**
 * §7.1: the one re-price, from a fresh quote: mid plus a third of the way to
 * the touch (a buy toward the ask, a sell toward the bid).
 */
export function repriceLimit(
  q: Pick<OptionQuote, 'bid' | 'ask'>,
  direction: 'buy' | 'sell',
): Decimal | undefined {
  const mid = quoteMid(q);
  if (!mid) return undefined;
  if (direction === 'buy')
    return cents(mid.plus(new Decimal(q.ask).minus(mid).div(3)), Decimal.ROUND_UP);
  return Decimal.max(cents(mid.minus(mid.minus(q.bid).div(3)), Decimal.ROUND_DOWN), 0);
}

/**
 * §11.1, back tests only: a buy fills at mid + slippage% of the premium, a
 * sell at mid − slippage%, never below zero. Before quotes were recorded the
 * mid is a trade price, so results say they were priced from trade prices.
 */
export function optionFillPrice(
  mid: Decimal.Value,
  direction: 'buy' | 'sell',
  slippagePct: Decimal.Value = OPTIONS_DEFAULTS.fillSlippagePct,
): Decimal {
  const m = new Decimal(mid);
  const k = new Decimal(slippagePct).div(100);
  return Decimal.max(
    direction === 'buy' ? m.times(k.plus(1)) : m.times(new Decimal(1).minus(k)),
    0,
  );
}

/** Labels shown wherever an options back test's results are (§11.2). */
export const OPTIONS_BACKTEST_LABEL = 'Options priced from trade prices, not quotes';

/**
 * N479: the quote stored on an options order's detail, the one it was priced
 * from or refused on, with its age in seconds at `now`. A side the quote did
 * not have is ''.
 */
export function quoteRecord(
  quote: OptionQuote,
  now: Date,
): { bid: string; ask: string; at: string; ageSec: number } {
  const side = (v: Decimal.Value) => {
    const d = new Decimal(v);
    return d.isFinite() ? d.toString() : '';
  };
  return {
    bid: side(quote.bid),
    ask: side(quote.ask),
    at: quote.at,
    ageSec: Math.max(0, Math.round((now.getTime() - Date.parse(quote.at)) / 1000)),
  };
}

/**
 * What a liquidity-aware options decision can end in besides an order (N506 to
 * N512, ADR 0145). Each is written as a refused row in the same list as order
 * refusals, so no decision ends without a record:
 * - `option_deferred`: the app's own options request budget had no room; the
 *   decision goes again on the next pass, a minute later (P0);
 * - `option_no_pick`: no contract could be picked (no list, no expiry, no
 *   strike); retried like a quote refusal (P3);
 * - `option_net_floor`: a credit set's net at the mids is under its floor (P1);
 * - `option_sit_out`: the day is a structural sit-out, wide across the whole
 *   strike band on two reads 30 minutes apart (P3);
 * - `option_min_credit`: the block's own minimum net credit was not met
 *   (N805, ADR 0219): retried like the net floor, but never counted.
 */
export type DecisionOutcomeCode =
  | 'option_deferred'
  | 'option_no_pick'
  | 'option_net_floor'
  | 'option_sit_out'
  | 'option_min_credit';

/**
 * The quote-quality refusals: the ones a later bar the same morning may clear
 * (N480), with a no-pick and a net-floor refusal now among them (N510).
 */
export const QUOTE_QUALITY_CODES: readonly (QuoteRefusal | DecisionOutcomeCode)[] = [
  'option_quote_missing',
  'option_quote_stale',
  'option_spread_wide',
  'option_no_pick',
  'option_net_floor',
  'option_min_credit',
];

/**
 * Outcomes that never count toward the rejections-in-a-row pause, and are
 * listed but never announced (N506, N510): a budget deferral is the app's own
 * doing, a structural sit-out day is a fact about the market (its quote
 * refusals that day are left out too), and a no-pick never reached the broker
 * (before N506 it left no row at all).
 */
export const UNCOUNTED_OPTION_CODES: readonly DecisionOutcomeCode[] = [
  'option_deferred',
  'option_sit_out',
  'option_no_pick',
  // N805 (Yong's D4, 2026-12-22): the block's own guard, a choice, not a fault.
  'option_min_credit',
];
