import type Decimal from 'decimal.js';

/**
 * Live quotes (Design v1.0 §6.5, §17.1). Every quote keeps the provider's
 * timestamp, the time the app received it, and its source, so staleness checks
 * and audits can tell them apart.
 */
export interface Quote {
  instrumentId: string;
  symbol: string;
  bid: Decimal;
  ask: Decimal;
  last: Decimal;
  /** Quantity a single order can take at this quote. */
  size: Decimal;
  /** Provider timestamp, ISO 8601 UTC. */
  at: string;
  receivedAt: string;
  source: string;
  /** False once the session has closed; the quote is then the last one of that session. */
  marketOpen: boolean;
  /** The data feed connection that answered, when it came through one (ADR 0108). */
  feedId?: string | undefined;
  /**
   * Trading in the stock is halted or paused, as the exchange's status on
   * Alpaca's stream last said (N660, ADR 0179). Only the stream knows: left
   * out, nothing is known of a halt.
   */
  halted?: boolean | undefined;
  /** The exchange's words for the last status change (e.g. "Trading Halt", "LULD pause"). */
  tradingStatus?: string | undefined;
  /** The limit up/limit down price band in force, from the stream (N660). */
  luld?: { up: Decimal; down: Decimal } | undefined;
}

export interface QuoteRequest {
  instrumentId: string;
  symbol: string;
}

/** A source of current prices. Real feeds sit behind this in Phase 4. */
export interface LiveQuoteProvider {
  readonly id: string;
  latestQuote(ref: QuoteRequest): Promise<Quote | undefined>;
  /**
   * Many instruments' latest quotes in few requests, by instrument id, for
   * feeds that serve several symbols per call (ADR 0087). Instruments without
   * a quote are left out. Feeds without it are asked one at a time.
   */
  latestQuotes?(refs: readonly QuoteRequest[]): Promise<Map<string, Quote>>;
  /**
   * The instrument's quote asked of its feed again now, past any per-pass
   * cache: the price at a send attempt, for the price collar (N325). Providers
   * without a cache need not have it; `latestQuote` is then asked instead.
   */
  freshQuote?(ref: QuoteRequest): Promise<Quote | undefined>;
}

/** Seconds between a quote's provider time and `now`. */
export function quoteAgeSec(quote: Pick<Quote, 'at'>, now: Date): number {
  return Math.max(0, (now.getTime() - Date.parse(quote.at)) / 1000);
}
