import type { Adjustment, VendorBar } from './adjust';
import type { ActionKind } from './factors';

/**
 * The store's view of a market-data vendor, so the store does not depend on
 * Alpaca's shapes beyond the adapter (ADR 0223: Alpaca is the only source
 * today; a later source needs its terms read first, addition C).
 *
 * Every method returns what the vendor sent, untouched, plus the number of
 * requests it took; the caller tags the rows with a batch.
 */

export interface AuctionDay {
  /** The vendor's day text, as sent. */
  d: string;
  /** Opening prints as sent (condition, price, size, time, exchange). */
  o: unknown[] | null;
  c: unknown[] | null;
}

export interface VendorAction {
  vendorActionId: string;
  kind: ActionKind;
  symbol: string;
  otherSymbol: string | null;
  exDate: string | null;
  recordDate: string | null;
  payableDate: string | null;
  processDate: string | null;
  oldRate: string | null;
  newRate: string | null;
  cashRate: string | null;
  payload: Record<string, unknown>;
}

export interface VendorListing {
  symbol: string;
  status: string | null;
  exchange: string | null;
  name: string | null;
  payload: Record<string, unknown>;
}

export interface Fetched<T> {
  data: T;
  requests: number;
}

export interface MarketDataVendor {
  /** Stored on every row: e.g. `alpaca`. */
  readonly vendor: string;
  /** Stored on every row: e.g. `sip`. */
  readonly feed: string;
  /** Daily bars by symbol for inclusive New York dates. */
  dailyBars(
    symbols: readonly string[],
    from: string,
    to: string,
    adjustment: Adjustment,
  ): Promise<Fetched<Map<string, VendorBar[]>>>;
  /** The day's auction prints by symbol. */
  auctions(
    symbols: readonly string[],
    from: string,
    to: string,
  ): Promise<Fetched<Map<string, AuctionDay[]>>>;
  /** Corporate actions with ex or effective dates in [from, to]. */
  corporateActions(
    symbols: readonly string[],
    from: string,
    to: string,
  ): Promise<Fetched<VendorAction[]>>;
  /** The vendor's listing records for these symbols (active and inactive). */
  listings(symbols: readonly string[]): Promise<Fetched<VendorListing[]>>;
  /** One tiny request: whether this key gets consolidated (SIP) data. */
  checkFeed(): Promise<{ ok: boolean; detail: string }>;
}
