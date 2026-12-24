import { loadSentimentDays, type Transaction } from '@tm/db';
import {
  checkPlatformIndexRequest,
  isPlatformIndex,
  platformIndexSeries,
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
  checkPlatformIndexRequest(request);
  const days = await inTenant((tx) => loadSentimentDays(tx, request.from, request.to));
  return platformIndexSeries(days, request, now);
}
