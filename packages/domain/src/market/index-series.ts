import { UnsupportedBarRequestError, type BarRequest, type BarSeries } from './bars';
import {
  cboeBars,
  CNN_DISPLAY_TERMS,
  indexListingBySymbol,
  type CboeDay,
  type IndexListing,
} from './indices';
import { FNG_PUBLISH_AT, fngBars, type StoredFngDay } from './sentiment';

/**
 * Daily series of the indices from their histories (N834, ADR 0223): the one
 * piece of code behind both places that serve them, Railway's index feed
 * (`apps/worker/src/cboe.ts`, `sentiment/history.ts`) and the Mac Studio's
 * market store, which holds a copy of the same histories. The bars, the notes
 * shown beside a result and the data version are therefore the same for the
 * same history.
 */

/** An index's whole daily history as its feed read it. */
export interface IndexHistory {
  days: CboeDay[];
  /** Identifies the file the days came from. */
  digest: string;
  source: 'cboe' | 'fred';
  /** Rows refused as malformed or impossible. */
  skipped: number;
  /** No open, high or low: FRED, or Cboe's close-only S&P 500 file (ADR 0146). */
  closeOnly: boolean;
  /** FRED is the listing's own source (NDX), not a stand-in for an unreachable Cboe. */
  fredByDesign: boolean;
}

/** The listing whose history answers a request; throws when the request cannot be answered. */
export function indexListingFor(req: BarRequest): IndexListing {
  const listing = indexListingBySymbol(req.symbol);
  if (!listing || listing.provider !== 'cboe') {
    throw new UnsupportedBarRequestError(`CBOE has no index history for ${req.symbol}`);
  }
  if (req.interval !== '1d') {
    throw new UnsupportedBarRequestError(
      `CBOE gives ${req.symbol} as daily bars only, not ${req.interval}`,
    );
  }
  if (req.from > req.to)
    throw new UnsupportedBarRequestError('The start date is after the end date');
  return listing;
}

/** A Cboe or FRED index's bars over the request's dates, with the notes to show beside them. */
export function indexHistorySeries(
  listing: IndexListing,
  h: IndexHistory,
  req: BarRequest,
  now: Date,
): BarSeries {
  const { bars, dropped } = cboeBars(h.days, req.from, req.to, now);
  const warnings = [
    h.fredByDesign
      ? `${req.symbol} is its end-of-day close, aligned to NYSE trading days (${listing.terms.attribution})`
      : `${req.symbol} is CBOE's end-of-day value, aligned to NYSE trading days (${listing.terms.attribution})`,
  ];
  if (h.fredByDesign) {
    warnings.push(
      `${req.symbol} comes from FRED (${listing.fredSeries}), closes only: each bar's open, high and low are its close`,
    );
  } else if (h.source === 'fred') {
    warnings.push(
      `CBOE could not be reached, so ${req.symbol} comes from FRED (${listing.fredSeries}): closes only, so each bar's open, high and low are its close`,
    );
  }
  if (h.source === 'cboe' && h.closeOnly) {
    warnings.push(
      `Cboe publishes ${req.symbol}'s history as closes only: each bar's open, high and low are its close`,
    );
  }
  if (h.skipped > 0) {
    warnings.push(
      `${h.skipped} ${h.skipped === 1 ? 'row' : 'rows'} of the ${req.symbol} file ${h.skipped === 1 ? 'was' : 'were'} left out as malformed or impossible (such as a high below the close)`,
    );
  }
  if (dropped.length > 0) {
    warnings.push(
      `${dropped.length} ${req.symbol} value${dropped.length === 1 ? '' : 's'} published on days the NYSE was closed ${dropped.length === 1 ? 'was' : 'were'} left out`,
    );
  }
  return { bars, dataVersion: `${h.source}-${h.digest}`, warnings };
}

/** Refuses a request a platform index (FNG) cannot answer. */
export function checkPlatformIndexRequest(req: BarRequest): void {
  if (req.interval !== '1d')
    throw new UnsupportedBarRequestError(
      `${req.symbol} has daily values only, not ${req.interval} bars`,
    );
  if (req.from > req.to)
    throw new UnsupportedBarRequestError('The start date is after the end date');
}

/** A platform index's bars (FNG, ADR 0140) from its stored days. */
export function platformIndexSeries(
  stored: readonly StoredFngDay[],
  req: BarRequest,
  now: Date,
): BarSeries {
  const days = stored.filter((d) => d.date >= req.from && d.date <= req.to);
  const last = days.at(-1);
  return {
    bars: fngBars(days, req.from, req.to, now),
    dataVersion: `cnn-${last?.date ?? 'none'}-${days.length}`,
    warnings: [
      `${req.symbol} is CNN's end-of-day score, known from ${FNG_PUBLISH_AT} ET on its day; values as currently published by CNN (${CNN_DISPLAY_TERMS.attribution})`,
    ],
  };
}
