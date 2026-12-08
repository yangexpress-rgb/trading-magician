import { and, desc, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import { lastRegularPriceTime } from '@tm/domain';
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
  /**
   * Older than the stale limit when it was taken, or a newer valuation of the
   * held instrument got no price (N650).
   */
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
    // The newest price, not the newest row: a book that has closed keeps
    // rewriting its last mark (never flagged stale at zero quantity), so the
    // latest row can carry a price from days before (N650).
    .orderBy(
      bookValuations.instrumentId,
      sql`${bookValuations.markAt} desc nulls last`,
      desc(bookValuations.sessionDate),
      desc(bookValuations.asOf),
    );
  // The newest valuation of each instrument still held: when it got no price
  // (options the feed does not price), an older price is not current (N650).
  const held = await tx
    .selectDistinctOn([bookValuations.instrumentId], {
      instrumentId: bookValuations.instrumentId,
      mark: bookValuations.mark,
      asOf: bookValuations.asOf,
    })
    .from(bookValuations)
    .where(and(inArray(bookValuations.instrumentId, ids), ne(bookValuations.quantity, '0')))
    .orderBy(bookValuations.instrumentId, desc(bookValuations.asOf));
  const newestHeld = new Map(held.map((h) => [h.instrumentId, h]));
  for (const r of rows) {
    if (r.mark === null) continue;
    const at = r.markAt ?? r.asOf;
    const head = newestHeld.get(r.instrumentId);
    const unpricedSince = head !== undefined && head.mark === null && head.asOf > at;
    out.set(r.instrumentId, {
      price: new Decimal(r.mark),
      at,
      stale: r.markStale || unpricedSince,
    });
  }
  return out;
}

/**
 * How far a valuation mark may trail the broker's latest position report and
 * still count as current (N650): two valuation passes.
 */
export const MARK_BEHIND_REPORT_MS = 10 * 60_000;

/**
 * A position's last price (N513, N650), one read for Execution › Positions and
 * the strategy page:
 * 1. the valuation's mark while it is current: not flagged stale, and not
 *    older than the broker's latest position report by more than two
 *    valuation passes;
 * 2. otherwise the broker's own price from that report, when it gave one;
 * 3. otherwise the old mark, flagged stale, with its time.
 */
export function positionPrice(
  mark: LatestMark | undefined,
  account: { brokerPositions: unknown; brokerPositionsAt: Date | null } | undefined,
  instrumentId: string,
): (LatestMark & { broker?: true }) | undefined {
  const reportAt = account?.brokerPositionsAt ?? null;
  // N653: a report made after the close is measured from that close, so the
  // session's last mark stays the price overnight; the broker's after-hours
  // price never stands in under the close's time.
  const reportPriceAt = reportAt ? (lastRegularPriceTime(reportAt.getTime()) ?? 0) : null;
  const behind =
    mark !== undefined &&
    reportPriceAt !== null &&
    reportPriceAt - mark.at.getTime() > MARK_BEHIND_REPORT_MS;
  if (mark && !mark.stale && !behind) return mark;
  const held = Array.isArray(account?.brokerPositions)
    ? (account.brokerPositions as StoredBrokerPosition[]).find(
        (b) => b.instrumentId === instrumentId,
      )
    : undefined;
  if (held?.price && reportAt)
    return {
      price: new Decimal(held.price),
      at: reportAt,
      stale: false,
      broker: true,
    };
  return mark ? { ...mark, stale: true } : undefined;
}
