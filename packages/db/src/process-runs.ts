import { and, asc, eq, inArray } from 'drizzle-orm';
import type { ProcessTrack } from '@tm/domain';
import type { Transaction } from './client';
import { strategyRuntimes, strategyTransitions } from './schema';
import type { ProcessRunState } from './runtime';

/**
 * An options process run as its run view shows it (process brief v0.1 §6,
 * ADR 0127 P3, N429): where each unit is, what brought it there, and every
 * move it made, oldest first. The moves are the run's `strategy_transition`
 * rows of kind `process`, each with its words as the worker wrote them.
 */
export interface ProcessMoveView {
  seq: number;
  decidedOn: string;
  /** The unit that moved (`unit-N`); null on a row without one. */
  unit: number | null;
  fromBlockId: string | null;
  /** `end` when the unit ended. */
  toBlockId: string;
  outcome: string;
  words: string;
}

export interface ProcessRunView {
  runtimeId: string;
  /** Empty until the run's first decision. */
  tracks: ProcessTrack[];
  endedReason: string | null;
  moves: ProcessMoveView[];
}

/** Each run's process state and moves. */
export async function listProcessRuns(
  tx: Transaction,
  runtimeIds: readonly string[],
): Promise<Map<string, ProcessRunView>> {
  const out = new Map<string, ProcessRunView>();
  if (runtimeIds.length === 0) return out;
  const states = await tx
    .select({ id: strategyRuntimes.id, state: strategyRuntimes.state })
    .from(strategyRuntimes)
    .where(inArray(strategyRuntimes.id, [...runtimeIds]));
  const rows = await tx
    .select()
    .from(strategyTransitions)
    .where(
      and(
        inArray(strategyTransitions.runtimeId, [...runtimeIds]),
        eq(strategyTransitions.kind, 'process'),
      ),
    )
    .orderBy(asc(strategyTransitions.seq));
  for (const id of runtimeIds) {
    const st = states.find((s) => s.id === id)?.state as
      { process?: ProcessRunState } | null | undefined;
    out.set(id, {
      runtimeId: id,
      tracks: st?.process?.tracks ?? [],
      endedReason: st?.process?.endedReason ?? null,
      moves: rows
        .filter((r) => r.runtimeId === id)
        .map((r) => {
          const why = (r.why as { words?: unknown }[] | null)?.[0];
          const unit = /^unit-(\d+)$/.exec(r.rowId ?? '');
          return {
            seq: r.seq,
            decidedOn: r.decidedOn,
            unit: unit ? Number(unit[1]) : null,
            fromBlockId: r.fromStateId,
            toBlockId: r.toStateId,
            outcome: r.outcome,
            words: typeof why?.words === 'string' ? why.words : '',
          };
        }),
    });
  }
  return out;
}
