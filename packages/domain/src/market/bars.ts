import Decimal from 'decimal.js';
import type { BarInterval, MarketField, PriceAdjustment, Session } from '../strategy/catalog';

/**
 * Historical bars (Design v1.0 §7.1, §18 Phase 2). Prices are decimals so the
 * back tester and the runtime compute identical values.
 */
export interface Bar {
  /** Bar start and end as UTC ISO instants; a bar is usable only once `end` has passed. */
  start: string;
  end: string;
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  volume: Decimal;
  /**
   * Options back tests (N664, ADR 0183): false when the contract had no trade
   * in the first 30 minutes of the session, so nothing fills on this bar.
   */
  openTraded?: boolean;
  /**
   * N1002 (ADR 0263): a bar joined from smaller ones (hourly and 4-hour bars from 30-minute bars)
   * that lacks some of them, usually a half hour in which nothing traded: how many. The bar keeps
   * its whole slot's times. Absent on a whole bar, and on bars that are not joined.
   */
  partsMissing?: number;
}

/** Shown beside a back test whose opens are the official opening auction (N663, ADR 0182). */
export const AUCTION_OPENS_WARNING =
  "Each day's open is the official opening auction price (SIP auctions), so at-the-open orders fill there; a day without an auction print keeps the first trade";
/** Shown when the auctions could not be read for a back test (N663). */
export const AUCTION_OPENS_MISSING_WARNING =
  "Opening auction prices weren't available from this feed, so each day's open is its first trade";

export interface BarRequest {
  instrumentId: string;
  symbol: string;
  assetClass: string;
  interval: BarInterval;
  /** Inclusive New York calendar dates, `YYYY-MM-DD`. */
  from: string;
  to: string;
  adjustment: PriceAdjustment;
  session: Session;
}

export interface BarSeries {
  bars: Bar[];
  /** Identifies the exact data returned, for back-test provenance (§7.2). */
  dataVersion: string;
  /** Data caveats to show beside results, e.g. a substituted session. */
  warnings: string[];
}

/**
 * Source of historical bars. Market-data providers sit behind this interface
 * (§21); the first implementation is the generated demo history.
 */
export interface HistoricalDataProvider {
  readonly id: string;
  readonly intervals: readonly BarInterval[];
  getBars(request: BarRequest): Promise<BarSeries>;
  /**
   * Many series in few requests, for feeds that serve several symbols per
   * call (paper runs over a stock group, ADR 0087). Each result lines up with
   * its request: the series, or the error that request alone would have
   * thrown. Feeds without it are asked one series at a time.
   */
  getBarsMany?(requests: readonly BarRequest[]): Promise<(BarSeries | Error)[]>;
}

export class UnsupportedBarRequestError extends Error {}

/**
 * A bar field as a number series. Bars carry no quotes, so `last`, `bid`,
 * `ask` and `mid` read the close, and `vwap` the typical price; the back
 * tester reports that substitution as an assumption.
 */
export function barField(bar: Bar, field: MarketField): Decimal {
  switch (field) {
    case 'open':
      return bar.open;
    case 'high':
      return bar.high;
    case 'low':
      return bar.low;
    case 'volume':
      return bar.volume;
    case 'vwap':
      return bar.high.plus(bar.low).plus(bar.close).div(3);
    case 'close':
    case 'last':
    case 'bid':
    case 'ask':
    case 'mid':
      return bar.close;
  }
}

export const SUBSTITUTED_FIELDS: readonly MarketField[] = ['last', 'bid', 'ask', 'mid', 'vwap'];

export const d = (v: Decimal.Value) => new Decimal(v);
