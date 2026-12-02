import { and, desc, inArray, isNotNull } from 'drizzle-orm';
import Decimal from 'decimal.js';
import type { Transaction } from './client';
import { bookValuations } from './schema';

/**
 * The latest price the valuation marked each instrument at (N504): the price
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
