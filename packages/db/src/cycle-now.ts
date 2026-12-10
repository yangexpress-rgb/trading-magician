import {
  cycleNow,
  readStoredExitCheck,
  regularSession,
  nyDate,
  type CycleNow,
  type CycleResult,
  type Ledger,
  type NowLeg,
  type NowPrice,
  type StoredExitReading,
  type UnderlyingNow,
} from '@tm/domain';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import Decimal from 'decimal.js';
import type { Transaction } from './client';
import { latestMarks, positionPrice } from './latest-marks';
import {
  instruments,
  strategyRuntimes,
  tradingAccounts,
  triggerEvents,
  watchQuotes,
} from './schema';

/**
 * Where each open cycle stands now (N675, ADR 0187; Yong's Cycles live-data
 * brief v0.1): NOW, value, open P/L, RETURN and the price ladder, one source
 * per cycle (`cycleNow` in @tm/domain). Reads only what is stored:
 * - the cycle's newest options exit check (N668 `trigger_event`, kind
 *   option_exit); for a stopped run's held cycle only when Positions cannot
 *   price it, with the check's time (brief §3 rule 5);
 * - each held leg's Positions price (`latestMarks` + `positionPrice`, N650),
 *   so the list, Details and Positions read one price;
 * - the underlying's `watch_quote` price (N292/N298): the regular session's
 *   last trade, or after the close the official daily-bar close; an
 *   after-hours trade (`extLast`) is never read here.
 * Closed cycles get nothing.
 */
export async function cycleNows(
  tx: Transaction,
  results: readonly CycleResult[],
  ledger: Ledger,
): Promise<Map<string, CycleNow>> {
  const out = new Map<string, CycleNow>();
  const open = results.filter((r) => r.closedAt === null);
  if (open.length === 0) return out;
  const openIds = new Set(open.map((r) => r.cycleId));

  // Held legs from the open lots, one per instrument and side.
  const held = new Map<string, Map<string, { lots: Ledger['open']; accountId: string }>>();
  for (const lot of ledger.open) {
    if (!openIds.has(lot.cycleId)) continue;
    const legs = held.get(lot.cycleId) ?? new Map();
    const key = `${lot.instrumentId}|${lot.side}|${lot.accountId}`;
    const leg = legs.get(key) ?? { lots: [], accountId: lot.accountId };
    leg.lots.push(lot);
    legs.set(key, leg);
    held.set(lot.cycleId, legs);
  }
  const instrumentIds = [
    ...new Set(
      [...held.values()].flatMap((m) => [...m.values()].map((l) => l.lots[0]?.instrumentId ?? '')),
    ),
  ].filter(Boolean);
  if (instrumentIds.length === 0) return out;

  const contracts = await tx
    .select({
      id: instruments.id,
      right: instruments.optionRight,
      strike: instruments.strike,
      expiry: instruments.expiry,
      underlyingId: instruments.underlyingId,
    })
    .from(instruments)
    .where(inArray(instruments.id, instrumentIds));
  const contractOf = new Map(contracts.map((c) => [c.id, c]));
  const underlyingIds = [
    ...new Set(contracts.flatMap((c) => (c.underlyingId ? [c.underlyingId] : []))),
  ];
  const underlyingSymbols = new Map(
    underlyingIds.length === 0
      ? []
      : (
          await tx
            .select({ id: instruments.id, symbol: instruments.symbol })
            .from(instruments)
            .where(inArray(instruments.id, underlyingIds))
        ).map((u) => [u.id, u.symbol]),
  );
  const quotes = new Map(
    underlyingSymbols.size === 0
      ? []
      : (
          await tx
            .select({
              symbol: watchQuotes.symbol,
              last: watchQuotes.last,
              priceAt: watchQuotes.priceAt,
            })
            .from(watchQuotes)
            .where(inArray(watchQuotes.symbol, [...new Set(underlyingSymbols.values())]))
        ).map((q) => [q.symbol, q]),
  );

  // Runs, for rule 5: a stopped run's held cycle reads Positions prices.
  const runtimeIds = [...new Set(open.map((r) => r.runtimeId))];
  const runs = await tx
    .select({ id: strategyRuntimes.id, status: strategyRuntimes.status })
    .from(strategyRuntimes)
    .where(inArray(strategyRuntimes.id, runtimeIds));
  const stopped = new Set(runs.filter((r) => r.status === 'stopped').map((r) => r.id));

  // The newest stored options exit check of each open cycle (N668).
  const readingRows = await tx
    .selectDistinctOn([triggerEvents.cycleId], {
      cycleId: triggerEvents.cycleId,
      evaluatedAt: triggerEvents.evaluatedAt,
      result: triggerEvents.result,
      values: triggerEvents.values,
    })
    .from(triggerEvents)
    .where(
      and(
        inArray(triggerEvents.runtimeId, runtimeIds),
        inArray(triggerEvents.cycleId, [...openIds]),
        eq(triggerEvents.phase, 'exit'),
        sql`${triggerEvents.values} ->> 'kind' = 'option_exit'`,
      ),
    )
    .orderBy(triggerEvents.cycleId, desc(triggerEvents.evaluatedAt));
  const readings = new Map<string, StoredExitReading>();
  for (const r of readingRows) {
    if (!r.cycleId) continue;
    const reading = readStoredExitCheck(
      (r.values ?? {}) as Record<string, string | null>,
      r.evaluatedAt,
      r.result,
    );
    if (reading) readings.set(r.cycleId, reading);
  }

  // Each held instrument's price as Positions reads it (N513/N650).
  const accountIds = [...new Set(ledger.open.map((l) => l.accountId))];
  const accounts = new Map(
    (
      await tx
        .select({
          id: tradingAccounts.id,
          brokerPositions: tradingAccounts.brokerPositions,
          brokerPositionsAt: tradingAccounts.brokerPositionsAt,
        })
        .from(tradingAccounts)
        .where(inArray(tradingAccounts.id, accountIds))
    ).map((a) => [a.id, a]),
  );
  const marks = await latestMarks(tx, instrumentIds);

  for (const r of open) {
    const legsHeld = held.get(r.cycleId);
    if (!legsHeld) continue;
    const legs: NowLeg[] = [];
    const prices = new Map<string, NowPrice>();
    let underlyingId: string | null = null;
    for (const { lots, accountId } of legsHeld.values()) {
      const first = lots[0];
      if (!first) continue;
      const qty = lots.reduce((s, l) => s.plus(l.quantity), new Decimal(0));
      if (qty.isZero()) continue;
      const cost = lots.reduce((s, l) => s.plus(l.openPrice.times(l.quantity)), new Decimal(0));
      const c = contractOf.get(first.instrumentId);
      const option =
        c?.right && c.strike && c.expiry
          ? { right: c.right, strike: c.strike, expiry: c.expiry }
          : null;
      if (option && c?.underlyingId) underlyingId ??= c.underlyingId;
      legs.push({
        instrumentId: first.instrumentId,
        side: first.side,
        quantity: qty,
        openPrice: cost.div(qty),
        multiplier: first.multiplier,
        fees: lots.reduce((s, l) => s.plus(l.fees), new Decimal(0)),
        option,
      });
      const p = positionPrice(
        marks.get(first.instrumentId),
        accounts.get(accountId),
        first.instrumentId,
      );
      if (p) prices.set(first.instrumentId, { price: p.price, at: p.at, stale: p.stale });
    }
    if (legs.length === 0) continue;
    const symbol = underlyingId ? underlyingSymbols.get(underlyingId) : undefined;
    const q = symbol ? quotes.get(symbol) : undefined;
    const underlying: UnderlyingNow | null = symbol
      ? {
          symbol,
          price: q ? q.last : null,
          at: q ? q.priceAt.toISOString() : null,
          basis: q ? quoteBasis(q.priceAt) : null,
        }
      : null;
    const realised = r.legs.some((l) => !l.closed.isZero()) ? r.net : null;
    out.set(
      r.cycleId,
      cycleNow({
        legs,
        realisedNet: realised,
        reading: readings.get(r.cycleId) ?? null,
        prices,
        underlying,
        stopped: stopped.has(r.runtimeId),
      }),
    );
  }
  return out;
}

/**
 * A watch price stamped at a session's close is that session's official close
 * (`watchPriceOf` writes the daily bar's close at the close's time); anything
 * else is a regular-session trade.
 */
function quoteBasis(at: Date): 'last' | 'close' {
  const session = regularSession(nyDate(at));
  return session && Date.parse(session.close) === at.getTime() ? 'close' : 'last';
}
