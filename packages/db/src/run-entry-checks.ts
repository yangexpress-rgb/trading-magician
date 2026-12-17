import { CONTEXT_INSTRUMENT_ID, walkExpressions, type StrategyDefinition } from '@tm/domain';
import {
  explainFromValues,
  isTriggerExplain,
  type TriggerExplain,
} from '@tm/domain/trigger-explain';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Transaction } from './client';
import { instruments, strategyRuntimes, strategyVersions, triggerEvents } from './schema';

/** Entry checks the strategy execution page lists, newest first: about six weeks of closes. */
export const ENTRY_CHECKS_LIMIT = 30;

/** One member's reading in a group run's Entry check (N750). */
export interface EntryCheckMember {
  instrumentId: string;
  symbol: string;
  explain: TriggerExplain;
}

/**
 * One recorded check of a run's Entry when (N750), as the runtime stored it:
 * the check is written on every pass that judges Entry, whether or not it
 * entered, so a close that decided "no entry" still has its reasoning.
 */
export interface RunEntryCheck {
  id: string;
  runtimeId: string;
  /** End of the newest bar the check read: for a daily rule, the close it judged. */
  dataTime: string;
  evaluatedAt: string;
  /** 'true', 'false' or 'unknown' (a value it needed was missing or stale). */
  result: string;
  /** Whether the pass acted: opened a cycle, added a batch, or (selection) entered or rotated out. */
  acted: boolean;
  /** The whole-condition reading; group runs read market-wide gates from it. */
  explain: TriggerExplain | null;
  /** False when the explanation was rebuilt from the stored values (checks before N742). */
  explainStored: boolean;
  /**
   * A selection run's reading for each selected member ("this stock" rules), or
   * null when the check kept none (checks recorded before N742, Dec 17 2026).
   */
  members: EntryCheckMember[] | null;
}

export interface RunEntryChecks {
  checks: RunEntryCheck[];
  /** More checks are stored than the list holds. */
  more: boolean;
}

/**
 * The Entry when checks the runtimes of one strategy recorded (N750). Every
 * pass that judges Entry stores a trigger event, but only checks that opened
 * a cycle were reachable (from the order), so a close that entered nothing
 * left no visible record (O-054, S00402). Newest first, at most `ENTRY_CHECKS_LIMIT`.
 */
export async function listStrategyEntryChecks(
  tx: Transaction,
  strategyId: string,
): Promise<RunEntryChecks> {
  const runs = await tx
    .select({ id: strategyRuntimes.id, definition: strategyVersions.definition })
    .from(strategyRuntimes)
    .leftJoin(strategyVersions, eq(strategyVersions.id, strategyRuntimes.versionId))
    .where(eq(strategyRuntimes.strategyId, strategyId));
  if (runs.length === 0) return { checks: [], more: false };
  const definitionOf = new Map(
    runs.map((r) => [r.id, r.definition as Partial<StrategyDefinition> | null]),
  );

  const rows = await tx
    .select()
    .from(triggerEvents)
    .where(
      and(
        inArray(
          triggerEvents.runtimeId,
          runs.map((r) => r.id),
        ),
        eq(triggerEvents.phase, 'entry'),
      ),
    )
    .orderBy(desc(triggerEvents.evaluatedAt), desc(triggerEvents.dataTime))
    .limit(ENTRY_CHECKS_LIMIT + 1);
  const kept = rows.slice(0, ENTRY_CHECKS_LIMIT);

  // Symbols for members and for the instruments the conditions name.
  const ids = new Set<string>();
  for (const e of kept) {
    const by = byInstrumentOf(e.detail);
    if (by) for (const id of Object.keys(by)) ids.add(id);
  }
  for (const def of definitionOf.values()) {
    const condition = def?.entry?.condition;
    if (!condition) continue;
    for (const x of walkExpressions(condition))
      if ('instrumentId' in x && x.instrumentId !== CONTEXT_INSTRUMENT_ID) ids.add(x.instrumentId);
  }
  const names = new Map<string, string>();
  if (ids.size > 0)
    for (const r of await tx
      .select({ id: instruments.id, symbol: instruments.symbol })
      .from(instruments)
      .where(inArray(instruments.id, [...ids])))
      names.set(r.id, r.symbol);

  return {
    checks: kept.map((e): RunEntryCheck => {
      const truth = e.result === 'true' ? true : e.result === 'false' ? false : null;
      let explain: TriggerExplain | null = isTriggerExplain(e.detail) ? e.detail : null;
      const explainStored = explain !== null;
      const condition = definitionOf.get(e.runtimeId)?.entry?.condition;
      const values = e.values;
      if (
        !explain &&
        condition &&
        typeof values === 'object' &&
        values !== null &&
        !('kind' in values)
      )
        explain = explainFromValues(
          condition,
          values as Record<string, unknown>,
          (id) => names.get(id),
          truth,
        );
      const by = byInstrumentOf(e.detail);
      const members = by
        ? Object.entries(by)
            .filter((entry): entry is [string, TriggerExplain] => isTriggerExplain(entry[1]))
            .map(([instrumentId, x]) => ({
              instrumentId,
              symbol: names.get(instrumentId) ?? instrumentId.slice(0, 8),
              explain: { v: x.v, truth: x.truth, leaves: x.leaves, anchors: x.anchors },
            }))
        : null;
      return {
        id: e.id,
        runtimeId: e.runtimeId,
        dataTime: e.dataTime.toISOString(),
        evaluatedAt: e.evaluatedAt.toISOString(),
        result: e.result,
        acted: e.qualified,
        explain: explain
          ? { v: explain.v, truth: explain.truth, leaves: explain.leaves, anchors: explain.anchors }
          : null,
        explainStored,
        members,
      };
    }),
    more: rows.length > ENTRY_CHECKS_LIMIT,
  };
}

function byInstrumentOf(detail: unknown): Record<string, unknown> | null {
  if (typeof detail !== 'object' || detail === null) return null;
  const by = (detail as { byInstrument?: unknown }).byInstrument;
  return typeof by === 'object' && by !== null ? (by as Record<string, unknown>) : null;
}
