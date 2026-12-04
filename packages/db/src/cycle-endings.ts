import { resolveCycleEnding, type CycleEnding, type CycleEndingEvidence } from '@tm/domain';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type { Transaction } from './client';
import {
  fills,
  orderIntents,
  strategyCycles,
  strategyRuntimes,
  strategyTransitions,
  strategyVersions,
  wheelSales,
} from './schema';

/**
 * Each closed cycle's ending (cycle-records brief v0.2 §3.2), gathered from
 * what the database stores: the order behind the fill that closed the
 * cycle's last lot, the cycle's own Exit reason and trigger, a process run's
 * last sale and a state machine's transition. The words come from
 * `resolveCycleEnding` in @tm/domain.
 */
export async function cycleEndings(
  tx: Transaction,
  closed: readonly { cycleId: string; closeFillId: string }[],
): Promise<Map<string, CycleEnding>> {
  const out = new Map<string, CycleEnding>();
  if (closed.length === 0) return out;
  const cycleIds = [...new Set(closed.map((c) => c.cycleId))];
  const fillIds = [...new Set(closed.map((c) => c.closeFillId))];

  const [closing, cycles, sales] = await Promise.all([
    tx
      .select({
        fillId: fills.id,
        kind: fills.kind,
        source: orderIntents.source,
        phase: orderIntents.phase,
        closeReason: orderIntents.closeReason,
        lifecycle: sql<string | null>`${orderIntents.optionDetail} ->> 'lifecycle'`,
        roll: sql<boolean>`(${orderIntents.optionDetail} -> 'roll') is not null`,
        cycleId: orderIntents.cycleId,
      })
      .from(fills)
      .innerJoin(orderIntents, eq(orderIntents.id, fills.intentId))
      .where(inArray(fills.id, fillIds)),
    tx
      .select({
        id: strategyCycles.id,
        exitReason: sql<string | null>`${strategyCycles.state} ->> 'exitReason'`,
        exitTriggered: sql<boolean>`${strategyCycles.exitTriggerEventId} is not null`,
      })
      .from(strategyCycles)
      .where(inArray(strategyCycles.id, cycleIds)),
    tx
      .select({ cycleId: wheelSales.cycleId, status: wheelSales.status })
      .from(wheelSales)
      .where(and(inArray(wheelSales.cycleId, cycleIds), isNotNull(wheelSales.closedAt)))
      .orderBy(desc(wheelSales.closedAt)),
  ]);
  const closingBy = new Map(closing.map((c) => [c.fillId, c]));
  const cycleBy = new Map(cycles.map((c) => [c.id, c]));
  const lastSale = new Map<string, string>();
  for (const s of sales) if (!lastSale.has(s.cycleId)) lastSale.set(s.cycleId, s.status);

  // A state machine's lots close in a later transition's cycle (ADR 0124 P3a).
  const closingCycles = [...new Set(closing.map((c) => c.cycleId))];
  const transitions =
    closingCycles.length === 0
      ? []
      : await tx
          .select({
            cycleId: strategyTransitions.cycleId,
            toStateId: strategyTransitions.toStateId,
            rowId: strategyTransitions.rowId,
            decidedOn: strategyTransitions.decidedOn,
            machine: sql<{
              states?: { id: string; name: string }[];
              rows?: { id: string }[];
            } | null>`${strategyVersions.definition} -> 'machine'`,
          })
          .from(strategyTransitions)
          .innerJoin(strategyRuntimes, eq(strategyRuntimes.id, strategyTransitions.runtimeId))
          .innerJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
          .where(
            and(
              inArray(strategyTransitions.cycleId, closingCycles),
              // Process moves (kind 'process') are a Wheel's, not a switch of state.
              inArray(strategyTransitions.kind, ['start', 'switch']),
            ),
          );
  const transitionBy = new Map(transitions.map((t) => [t.cycleId, t]));

  for (const { cycleId, closeFillId } of closed) {
    const c = closingBy.get(closeFillId);
    const cycle = cycleBy.get(cycleId);
    const t = c ? transitionBy.get(c.cycleId) : undefined;
    const evidence: CycleEndingEvidence = {
      closingFillKind: c?.kind ?? null,
      closingSource: c?.source ?? null,
      closingPhase: c?.phase ?? null,
      closeReason: c?.closeReason ?? null,
      lifecycle: c?.lifecycle ?? null,
      roll: c?.roll ?? false,
      transition: t
        ? {
            toStateName: t.machine?.states?.find((s) => s.id === t.toStateId)?.name ?? t.toStateId,
            rowLabel: rowLabel(t.machine?.rows, t.rowId),
            decidedOn: t.decidedOn,
          }
        : null,
      wheelStatus: lastSale.get(cycleId) ?? null,
      exitReason: cycle?.exitReason ?? null,
      exitTriggered: cycle?.exitTriggered ?? false,
    };
    out.set(cycleId, resolveCycleEnding(evidence));
  }
  return out;
}

function rowLabel(rows: { id: string }[] | undefined, rowId: string | null): string | null {
  if (!rowId) return null;
  const i = rows?.findIndex((r) => r.id === rowId) ?? -1;
  return i >= 0 ? `Row ${i + 1}` : 'A removed row';
}
