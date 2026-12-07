import { and, desc, inArray, isNotNull } from 'drizzle-orm';
import Decimal from 'decimal.js';
import type { StoredBrokerPosition } from './account-holdings';
import type { Transaction } from './client';
import { bookValuations } from './schema';

/**
 * The latest price the valuation marked each instrument at (N513): the price
 * from the account's feed, stored with every book every few minutes in
 * session (`book_valuation.mark`). After the close it is the session's last
 * price, so it reads as "the last price" while the market is shut.
 */
export interface LatestMark {
  price: Decimal;
  /** When the feed's price is from. */
  at: Date;
  /** Older than the stale limit when it was taken. */
  stale: boolean;
}

export async function latestMarks(
  tx: Transaction,
  instrumentIds: readonly string[],
): Promise<Map<string, LatestMark>> {
  const out = new Map<string, LatestMark>();
  const ids = [...new Set(instrumentIds)];
  if (ids.length === 0) return out;
  const rows = await tx
    .selectDistinctOn([bookValuations.instrumentId], {
      instrumentId: bookValuations.instrumentId,
      mark: bookValuations.mark,
      markAt: bookValuations.markAt,
      markStale: bookValuations.markStale,
      asOf: bookValuations.asOf,
    })
    .from(bookValuations)
    .where(and(inArray(bookValuations.instrumentId, ids), isNotNull(bookValuations.mark)))
    .orderBy(
      bookValuations.instrumentId,
      desc(bookValuations.sessionDate),
      desc(bookValuations.asOf),
    );
  for (const r of rows) {
    if (r.mark === null) continue;
    out.set(r.instrumentId, {
      price: new Decimal(r.mark),
      at: r.markAt ?? r.asOf,
      stale: r.markStale,
    });
  }
  return out;
}

/**
 * A position's last price (N513): the valuation's mark while it is fresh;
 * otherwise the broker's own price for it from its last report, when it gave
 * one (options, which the feed may not price); otherwise the stale mark.
 * Execution › Positions and the strategy page both read prices this way.
 */
export function positionPrice(
  mark: LatestMark | undefined,
  account: { brokerPositions: unknown; brokerPositionsAt: Date | null } | undefined,
  instrumentId: string,
): (LatestMark & { broker?: true }) | undefined {
  if (mark && !mark.stale) return mark;
  const held = Array.isArray(account?.brokerPositions)
    ? (account.brokerPositions as StoredBrokerPosition[]).find(
        (b) => b.instrumentId === instrumentId,
      )
    : undefined;
  if (held?.price && account?.brokerPositionsAt)
    return {
      price: new Decimal(held.price),
      at: account.brokerPositionsAt,
      stale: false,
      broker: true,
    };
  return mark;
}
