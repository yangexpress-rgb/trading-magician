import { isMlMetric, quoteAgeSec, type Quote } from '@tm/domain';
import type Decimal from 'decimal.js';

/**
 * N961 (ADR 0244): the last checks before a real-money order leaves (the
 * agreed TradeStation design, v5 §5). They apply only to live runs that are
 * not dry runs; paper and dry runs never see them.
 */

/** A live order's price may be at most this far from the market's price now. */
export const LIVE_PRICE_BAND_PCT = 5;
/** The market price must be at most this old when a live order goes. */
export const LIVE_QUOTE_MAX_AGE_SEC = 60;

/** The runaway breaker: more live sends on one account than this stops the account. */
export const RUNAWAY_LIMITS = { tenMinutes: 10, day: 40 } as const;

export type PriceCheck =
  { kind: 'ok' } | { kind: 'wait'; reason: string } | { kind: 'refuse'; reason: string };

/**
 * Compares the price the order goes at (its limit, else the price the
 * decision saw) with the market's price now: the middle of bid and ask, or the
 * last trade when there is no two-sided quote. A stale or missing price waits;
 * a halted symbol waits; a price outside the band refuses the order.
 */
export function livePriceCheck(input: {
  orderPrice: Decimal | undefined;
  quote: Quote | undefined;
  now: Date;
}): PriceCheck {
  const { quote, now } = input;
  if (!quote) return { kind: 'wait', reason: 'no market price yet' };
  if (quote.halted) return { kind: 'wait', reason: `${quote.symbol} is halted` };
  if (quoteAgeSec(quote, now) > LIVE_QUOTE_MAX_AGE_SEC)
    return { kind: 'wait', reason: `the market price for ${quote.symbol} is stale` };
  const twoSided = quote.bid.gt(0) && quote.ask.gt(0) && quote.ask.gte(quote.bid);
  const market = twoSided ? quote.bid.plus(quote.ask).div(2) : quote.last;
  if (!market.gt(0)) return { kind: 'wait', reason: 'no market price yet' };
  if (!input.orderPrice || !input.orderPrice.gt(0)) return { kind: 'ok' };
  const offPct = input.orderPrice.minus(market).abs().div(market).times(100);
  if (offPct.gt(LIVE_PRICE_BAND_PCT))
    return {
      kind: 'refuse',
      reason: `Price check: the order's price ${input.orderPrice.toFixed(2)} is ${offPct.toFixed(1)}% from ${quote.symbol}'s market price ${market.toFixed(2)} (at most ${LIVE_PRICE_BAND_PCT}%)`,
    };
  return { kind: 'ok' };
}

/** The breaker's reason when the account's live sends are past a limit, else undefined. */
export function runawayReason(counts: { tenMinutes: number; day: number }): string | undefined {
  if (counts.tenMinutes >= RUNAWAY_LIMITS.tenMinutes)
    return `Runaway breaker: ${counts.tenMinutes} live orders in 10 minutes (limit ${RUNAWAY_LIMITS.tenMinutes})`;
  if (counts.day >= RUNAWAY_LIMITS.day)
    return `Runaway breaker: ${counts.day} live orders today (limit ${RUNAWAY_LIMITS.day})`;
  return undefined;
}

/** The ML host (the Mac Studio) silent this long makes its readings stale for live entries. */
export const STUDIO_STALE_AFTER_MIN = 30;

/** Whether a strategy's rules read anything the Studio makes (model scores). */
export function readsStudio(definition: unknown): boolean {
  const text = JSON.stringify(definition) ?? '';
  for (const m of text.matchAll(/"metric":"([^"]+)"/g)) if (m[1] && isMlMetric(m[1])) return true;
  return false;
}

/** The refusal for a live entry when the Studio's readings are stale, else undefined. */
export function studioStaleReason(silentMin: number | undefined): string | undefined {
  if (silentMin === undefined || silentMin <= STUDIO_STALE_AFTER_MIN) return undefined;
  return `Studio-freshness guard: the Mac Studio has not reported for ${Math.round(silentMin)} minutes, so this strategy's model scores may be stale; no new entries until it reports`;
}
