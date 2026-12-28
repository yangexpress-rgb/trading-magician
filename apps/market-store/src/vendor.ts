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
  /**
   * Daily bars by symbol for inclusive New York dates. `tickerOn`, a day or `-`, asks for the
   * company that had the ticker on that day, or for the ticker's own bars without its renames
   * (N877); by default Alpaca joins a company's days under all its tickers.
   */
  dailyBars(
    symbols: readonly string[],
    from: string,
    to: string,
    adjustment: Adjustment,
    tickerOn?: string,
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

/** Alpaca's bar sizes the store keeps beside daily (N818). */
export type IntradayTimeframe = '1Min' | '5Min' | '30Min';

/**
 * Intraday stock bars (N818): raw, every page handed to `onPage` as it comes,
 * so a month of 100 symbols never sits in memory at once.
 */
export interface IntradayVendor {
  readonly vendor: string;
  readonly feed: string;
  intradayBars(
    symbols: readonly string[],
    timeframe: IntradayTimeframe,
    /** RFC 3339 instants, inclusive, as Alpaca takes them. */
    start: string,
    end: string,
    onPage: (bars: Map<string, VendorBar[]>) => Promise<void>,
    /** Raw unless asked otherwise: only raw bars are stored, adjusted ones are compared (N849). */
    adjustment?: Adjustment,
    /** The company that had the ticker on this day, as for daily bars (N877). */
    tickerOn?: string,
  ): Promise<{ requests: number }>;
}

/** One option contract as Alpaca's contracts endpoint lists it. */
export interface VendorOptionContract {
  symbol: string;
  underlying: string;
  rootSymbol: string | null;
  expiry: string;
  right: 'call' | 'put';
  /** The strike as served (text). */
  strike: string;
  status: string | null;
  payload: Record<string, unknown>;
}

/** An option bar as Alpaca's option bars endpoint returns it. */
export interface VendorOptionBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  n?: number;
  vw?: number;
}

/** Options history (N818): contracts (active and expired) and their OPRA bars. */
export interface OptionsVendor {
  readonly vendor: string;
  /** The options feed stored on every row (`opra`). */
  readonly optionsFeed: string;
  optionContracts(
    underlying: string,
    query: { status: 'active' | 'inactive'; expirationGte: string; expirationLte: string },
    onPage: (contracts: VendorOptionContract[]) => Promise<void>,
  ): Promise<{ requests: number }>;
  optionBars(
    symbols: readonly string[],
    timeframe: '1Day' | '30Min' | '1Min',
    from: string,
    to: string,
    onPage: (bars: Map<string, VendorOptionBar[]>) => Promise<void>,
  ): Promise<{ requests: number }>;
}

/** One contract's quote, last trade and greeks as Alpaca's option snapshots endpoint returns them (N927). */
export interface VendorOptionSnapshot {
  symbol: string;
  /** Latest OPRA best bid and offer: prices, sizes, exchanges, time. */
  quote: {
    bp: number;
    bs: number;
    bx?: string;
    ap: number;
    as: number;
    ax?: string;
    t: string;
  } | null;
  /** Latest OPRA trade. */
  trade: { p: number; s: number; x?: string; t: string } | null;
  iv: number | null;
  greeks: { delta?: number; gamma?: number; theta?: number; vega?: number; rho?: number } | null;
}

/** Live option quotes (N927): a chain's snapshots and the underlyings' last prices. */
export interface OptionQuotesVendor {
  readonly vendor: string;
  readonly optionsFeed: string;
  optionSnapshots(
    underlying: string,
    query: { strikeGte: number; strikeLte: number; expiryGte: string; expiryLte: string },
  ): Promise<{ snapshots: VendorOptionSnapshot[]; requests: number }>;
  /** Each symbol's latest SIP trade price and its time. */
  latestPrices(
    symbols: readonly string[],
  ): Promise<{ prices: Map<string, { p: number; t: string }>; requests: number }>;
}
