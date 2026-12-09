import type { ConditionGroup, StrategyDefinition } from '@tm/domain';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Transaction } from './client';
import { OrderError } from './orders';
import {
  instruments,
  strategyCycles,
  strategyRuntimes,
  strategyVersions,
  triggerEvents,
} from './schema';

/** Checks a cycle record lists, newest first: about four months of daily closes. */
export const EXIT_CHECKS_LIMIT = 90;

/** One recorded check of a cycle's Exit when (N657), as the runtime stored it. */
export interface CycleExitCheck {
  id: string;
  /** End of the newest bar the check read: for a daily rule, the close it judged. */
  dataTime: string;
  evaluatedAt: string;
  /** 'true', 'false' or 'unknown' (a value it needed was missing or stale). */
  result: string;
  /** Whether it fired the Exit: the rule held and the trigger let it fire. */
  fired: boolean;
  /** Leaf values by expression id, as stored with the check. */
  values: Record<string, string | null>;
}

export interface CycleExitChecks {
  cycleId: string;
  /** The Exit when the run's version checks; null for runs that have none (state machines, processes). */
  condition: ConditionGroup | null;
  /** The instrument "this instrument" stands for in a group pick's cycle. */
  contextInstrumentId: string | null;
  /** Symbols of every instrument the lines may name. */
  symbols: Record<string, string>;
  checks: CycleExitCheck[];
  /** More checks are stored than the list holds. */
  more: boolean;
}

/**
 * The Exit when checks the runtime recorded for one cycle (N657): each pass
 * that judged Exit when stores a trigger event with the values it read, but
 * until now only an order's own check was shown, so a check that did not fire
 * left nothing to see. Newest first, at most `EXIT_CHECKS_LIMIT`.
 */
export async function listCycleExitChecks(
  tx: Transaction,
  cycleId: string,
): Promise<CycleExitChecks> {
  const [row] = await tx
    .select({
      id: strategyCycles.id,
      state: strategyCycles.state,
      definition: strategyVersions.definition,
    })
    .from(strategyCycles)
    .innerJoin(strategyRuntimes, eq(strategyRuntimes.id, strategyCycles.runtimeId))
    .leftJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
    .where(eq(strategyCycles.id, cycleId));
  if (!row) throw new OrderError('not_found', 'Cycle not found');

  const state = (row.state ?? {}) as {
    slot?: { instrumentId?: string };
    group?: string;
  };
  const def = row.definition as Partial<StrategyDefinition> | null;
  const group = state.group ? def?.groups?.find((g) => g.id === state.group) : undefined;
  const condition = (group ? group.exit.condition : def?.exit?.condition) ?? null;

  const rows = await tx
    .select()
    .from(triggerEvents)
    .where(and(eq(triggerEvents.cycleId, cycleId), eq(triggerEvents.phase, 'exit')))
    .orderBy(desc(triggerEvents.evaluatedAt), desc(triggerEvents.dataTime))
    .limit(EXIT_CHECKS_LIMIT + 1);

  const ids = new Set<string>();
  if (state.slot?.instrumentId) ids.add(state.slot.instrumentId);
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object')
      for (const [k, x] of Object.entries(v)) {
        if (k === 'instrumentId' && typeof x === 'string') ids.add(x);
        else walk(x);
      }
  };
  walk(condition);
  const found = ids.size
    ? await tx
        .select({ id: instruments.id, symbol: instruments.symbol })
        .from(instruments)
        .where(inArray(instruments.id, [...ids]))
    : [];

  return {
    cycleId: row.id,
    condition,
    contextInstrumentId: state.slot?.instrumentId ?? null,
    symbols: Object.fromEntries(found.map((i) => [i.id, i.symbol])),
    checks: rows.slice(0, EXIT_CHECKS_LIMIT).map((e) => ({
      id: e.id,
      dataTime: e.dataTime.toISOString(),
      evaluatedAt: e.evaluatedAt.toISOString(),
      result: e.result,
      fired: e.qualified,
      values: (e.values ?? {}) as Record<string, string | null>,
    })),
    more: rows.length > EXIT_CHECKS_LIMIT,
  };
}
