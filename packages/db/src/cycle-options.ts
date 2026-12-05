import {
  nyDate,
  optionStory,
  type CycleResult,
  type Ledger,
  type OptionOrderDetail,
  type OptionStory,
  type StoryLeg,
} from '@tm/domain';
import { eq, inArray, sql } from 'drizzle-orm';
import type { Transaction } from './client';
import { fills, instruments, orderIntents } from './schema';

/**
 * Each options cycle's trade story (cycle-records brief v0.2 §4.1): its
 * option legs with their contracts' terms, the order behind its first entry
 * fill (max loss and the §4.3 snapshots, as stored at pricing time) and the
 * order behind its last closing fill (the underlying's price at exit). The
 * story itself is `optionStory` in @tm/domain. Stock-only cycles get none.
 */
export async function cycleOptionStories(
  tx: Transaction,
  results: readonly CycleResult[],
  ledger: Ledger,
): Promise<Map<string, OptionStory>> {
  const out = new Map<string, OptionStory>();
  const instrumentIds = [...new Set(results.flatMap((r) => r.legs.map((l) => l.instrumentId)))];
  if (instrumentIds.length === 0) return out;
  const contracts = await tx
    .select({
      id: instruments.id,
      right: instruments.optionRight,
      strike: instruments.strike,
      expiry: instruments.expiry,
      multiplier: instruments.multiplier,
    })
    .from(instruments)
    .where(inArray(instruments.id, instrumentIds));
  const option = new Map(
    contracts.flatMap((c) =>
      c.right && c.strike && c.expiry
        ? [[c.id, { right: c.right, strike: c.strike, expiry: c.expiry, multiplier: c.multiplier }]]
        : [],
    ),
  );
  const optionCycles = new Set(
    results.filter((r) => r.legs.some((l) => option.has(l.instrumentId))).map((r) => r.cycleId),
  );
  if (optionCycles.size === 0) return out;

  // The fills that opened and closed each cycle's option lots.
  const openFills = new Map<string, Set<string>>();
  const closeFills = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, cycleId: string, id: string) => {
    const set = m.get(cycleId) ?? new Set<string>();
    set.add(id);
    m.set(cycleId, set);
  };
  for (const lot of ledger.closed) {
    if (!optionCycles.has(lot.cycleId) || !option.has(lot.instrumentId)) continue;
    add(openFills, lot.cycleId, lot.openFillId);
    add(closeFills, lot.cycleId, lot.closeFillId);
  }
  for (const lot of ledger.open) {
    if (!optionCycles.has(lot.cycleId) || !option.has(lot.instrumentId)) continue;
    add(openFills, lot.cycleId, lot.openFillId);
  }
  const fillIds = [
    ...new Set([...openFills.values(), ...closeFills.values()].flatMap((s) => [...s])),
  ];
  const rows =
    fillIds.length === 0
      ? []
      : await tx
          .select({
            fillId: fills.id,
            filledAt: fills.filledAt,
            intentId: orderIntents.id,
            // One open: a combo's group, or the orders one pass placed together (a process places
            // each block's leg on its own, so a bought straddle is two orders of one pass; rows of
            // one pass share created_at).
            group: sql<string>`coalesce(${orderIntents.orderGroupId}, ${orderIntents.createdAt}::text)`,
            detail: orderIntents.optionDetail,
          })
          .from(fills)
          .innerJoin(orderIntents, eq(orderIntents.id, fills.intentId))
          .where(inArray(fills.id, fillIds));
  const byFill = new Map(rows.map((r) => [r.fillId, r]));

  for (const r of results) {
    if (!optionCycles.has(r.cycleId)) continue;
    const legs: StoryLeg[] = r.legs.flatMap((l) => {
      const c = option.get(l.instrumentId);
      return c
        ? [
            {
              right: c.right,
              strike: c.strike,
              expiry: c.expiry,
              side: l.side,
              opened: l.opened.toString(),
              closed: l.closed.toString(),
              averageOpen: l.averageOpen.toString(),
              averageClose: l.averageClose?.toString() ?? null,
              multiplier: c.multiplier,
            },
          ]
        : [];
    });
    const opening = [...(openFills.get(r.cycleId) ?? [])]
      .flatMap((id) => byFill.get(id) ?? [])
      .sort((a, b) => a.filledAt.getTime() - b.filledAt.getTime());
    const closing = [...(closeFills.get(r.cycleId) ?? [])]
      .flatMap((id) => byFill.get(id) ?? [])
      .sort((a, b) => b.filledAt.getTime() - a.filledAt.getTime());
    const first = opening[0];
    const story = optionStory({
      legs,
      openedOn: nyDate(first?.filledAt ?? r.openedAt),
      opens: Math.max(new Set(opening.map((o) => o.group)).size, 1),
      entryDetail: (first?.detail as OptionOrderDetail | null) ?? null,
      exitDetail: (closing[0]?.detail as OptionOrderDetail | null) ?? null,
    });
    if (story) out.set(r.cycleId, story);
  }
  return out;
}
