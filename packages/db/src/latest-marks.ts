import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import Decimal from 'decimal.js';
import type { StoredBrokerPosition } from './account-holdings';
import type { Transaction } from './client';
import { bookValuations } from './schema';

/**
 * The latest price the valuation marked each instrument at (N513): the price
 * from the account's feed, stored with every book every few minutes in
 * session (`book_valuation.mark`). After the close it is the session's last
 * price, so it reads as "the last price" while the market is shut. Only the
 * newest valuation's own fresh price is current; `positionPrice` then turns to
 * the broker's report, and keeps an older price only as a stale last resort.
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
  /** Only this run's valuation rows (the strategy page); every run's otherwise. */
  runtimeId?: string,
): Promise<Map<string, LatestMark>> {
  const out = new Map<string, LatestMark>();
  const ids = [...new Set(instrumentIds)];
  if (ids.length === 0) return out;
  const scope = (onlyMarked: boolean) =>
    and(
      inArray(bookValuations.instrumentId, ids),
      runtimeId ? eq(bookValuations.runtimeId, runtimeId) : undefined,
      onlyMarked ? isNotNull(bookValuations.mark) : undefined,
    );
  const pick = {
    instrumentId: bookValuations.instrumentId,
    mark: bookValuations.mark,
    markAt: bookValuations.markAt,
    markStale: bookValuations.markStale,
    asOf: bookValuations.asOf,
  };
  const order = [
    bookValuations.instrumentId,
    desc(bookValuations.sessionDate),
    desc(bookValuations.asOf),
  ] as const;
  // The newest valuation of each instrument, priced or not, and its newest priced one.
  const [newest, priced] = await Promise.all([
    tx
      .selectDistinctOn([bookValuations.instrumentId], pick)
      .from(bookValuations)
      .where(scope(false))
      .orderBy(...order),
    tx
      .selectDistinctOn([bookValuations.instrumentId], pick)
      .from(bookValuations)
      .where(scope(true))
      .orderBy(...order),
  ]);
  const latest = new Map(newest.map((r) => [r.instrumentId, r]));
  for (const r of priced) {
    if (r.mark === null) continue;
    const head = latest.get(r.instrumentId);
    // A price counts as current only when the newest valuation took it and
    // it was fresh then. An older price (the newest valuation got none) is
    // kept as stale, so it is never read as current (Yong, Dec 7: S00083).
    const current = head !== undefined && head.asOf.getTime() === r.asOf.getTime();
    out.set(r.instrumentId, {
      price: new Decimal(r.mark),
      at: r.markAt ?? r.asOf,
      stale: r.markStale || !current,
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
