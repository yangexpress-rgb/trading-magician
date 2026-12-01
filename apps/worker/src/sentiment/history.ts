import { loadSentimentDays, type Transaction } from '@tm/db';
import {
  CNN_DISPLAY_TERMS,
  FNG_PUBLISH_AT,
  fngBars,
  isPlatformIndex,
  UnsupportedBarRequestError,
  type BarRequest,
  type BarSeries,
} from '@tm/domain';

/**
 * Bars of a platform index (FNG, ADR 0140), read from the stored table for
 * every tenant alike: no data feed, no route, no credential. Daily only.
 */
/** How a chart names where FNG's values came from. */
export const PLATFORM_FEED = {
  id: 'platform:cnn',
  name: 'CNN Fear & Greed (stored by the app)',
  provider: 'cnn',
} as const;

export function isPlatformRequest(request: Pick<BarRequest, 'assetClass' | 'symbol'>): boolean {
  return isPlatformIndex(request.assetClass, request.symbol);
}

export async function platformBars(
  inTenant: <T>(fn: (tx: Transaction) => Promise<T>) => Promise<T>,
  request: BarRequest,
  now: Date,
): Promise<BarSeries> {
  if (request.interval !== '1d')
    throw new UnsupportedBarRequestError(
      `${request.symbol} has daily values only, not ${request.interval} bars`,
    );
  if (request.from > request.to)
    throw new UnsupportedBarRequestError('The start date is after the end date');
  const days = await inTenant((tx) => loadSentimentDays(tx, request.from, request.to));
  const bars = fngBars(days, request.from, request.to, now);
  const last = days.at(-1);
  return {
    bars,
    dataVersion: `cnn-${last?.date ?? 'none'}-${days.length}`,
    warnings: [
      `${request.symbol} is CNN's end-of-day score, known from ${FNG_PUBLISH_AT} New York on its day; values as currently published by CNN (${CNN_DISPLAY_TERMS.attribution})`,
    ],
  };
}
