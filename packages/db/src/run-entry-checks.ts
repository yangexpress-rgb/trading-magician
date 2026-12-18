import { CONTEXT_INSTRUMENT_ID, walkExpressions, type StrategyDefinition } from '@tm/domain';
import {
  explainFromValues,
  isTriggerExplain,
  type TriggerExplain,
} from '@tm/domain/trigger-explain';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Transaction } from './client';
import {
  instruments,
  strategyCycles,
  strategyRuntimes,
  strategyVersions,
  triggerEvents,
} from './schema';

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
  /** A Selection close's funding (N764), or null for checks before it and other runs. */
  funding: EntryCheckFunding | null;
}

/** A Selection pick in a check's funding (N764): its symbol and rank at that close. */
export interface EntryFundingPick {
  instrumentId: string;
  symbol: string;
  /** Rank in the strategy's ranking at that close (1 = best), when the run kept it. */
  rank: number | null;
}

/** A pick whose Entry conditions held but whose cash wasn't there (N764). */
export interface EntryNotFundedPick extends EntryFundingPick {
  /** What its Entry would have cost, and the room left for it, in dollars. */
  needed: string;
  left: string;
  /** Cut at the close it was decided at, or at the open's re-decide at the open's prices. */
  when: 'close' | 'open';
}

/**
 * How a Selection close funded its new picks (N764, O-042): in rank order,
 * until buying power or the strategy's exposure room ran out. The rest are
 * met, not funded: no order, no notice, never a rejection.
 */
export interface EntryCheckFunding {
  funded: EntryFundingPick[];
  notFunded: EntryNotFundedPick[];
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

  // Picks funded at the close that the open's re-decide couldn't fund (N764):
  // their cycle ended with the reason, and the check lists them with the rest.
  const openMisses = new Map<string, { instrumentId: string; needed: string; left: string }[]>();
  const fundedEvents = kept.filter((e) => fundingOf(e.detail)).map((e) => e.id);
  if (fundedEvents.length > 0)
    for (const r of await tx
      .select({ eventId: strategyCycles.entryTriggerEventId, state: strategyCycles.state })
      .from(strategyCycles)
      .where(
        and(
          inArray(strategyCycles.entryTriggerEventId, fundedEvents),
          eq(strategyCycles.status, 'aborted'),
        ),
      )) {
      const st = r.state as {
        slot?: { instrumentId?: string };
        notFunded?: { when?: string; needed?: string; left?: string };
      } | null;
      const id = st?.slot?.instrumentId;
      if (!r.eventId || !id || st?.notFunded?.when !== 'open') continue;
      const list = openMisses.get(r.eventId) ?? [];
      list.push({
        instrumentId: id,
        needed: st.notFunded.needed ?? '0',
        left: st.notFunded.left ?? '0',
      });
      openMisses.set(r.eventId, list);
    }

  // Symbols for members, picks and the instruments the conditions name.
  const ids = new Set<string>();
  for (const e of kept) {
    const by = byInstrumentOf(e.detail);
    if (by) for (const id of Object.keys(by)) ids.add(id);
    const f = fundingOf(e.detail);
    if (f) for (const p of [...f.funded, ...f.notFunded]) ids.add(p.instrumentId);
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
        funding: fundingView(fundingOf(e.detail), openMisses.get(e.id) ?? [], names),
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

interface StoredFunding {
  funded: { instrumentId: string; rank: number | null }[];
  notFunded: {
    instrumentId: string;
    rank: number | null;
    needed: string;
    left: string;
    when: 'close' | 'open';
  }[];
}

function fundingOf(detail: unknown): StoredFunding | null {
  if (typeof detail !== 'object' || detail === null) return null;
  const f = (detail as { funding?: unknown }).funding;
  if (typeof f !== 'object' || f === null) return null;
  const { funded, notFunded } = f as { funded?: unknown; notFunded?: unknown };
  if (!Array.isArray(funded) || !Array.isArray(notFunded)) return null;
  return { funded, notFunded } as StoredFunding;
}

/** The close's cut, with the open's misses moved from funded to met, not funded. */
function fundingView(
  stored: StoredFunding | null,
  missedAtOpen: readonly { instrumentId: string; needed: string; left: string }[],
  names: ReadonlyMap<string, string>,
): EntryCheckFunding | null {
  if (!stored) return null;
  const symbol = (id: string) => names.get(id) ?? id.slice(0, 8);
  const missed = new Map(missedAtOpen.map((m) => [m.instrumentId, m]));
  const notFunded: EntryNotFundedPick[] = stored.notFunded.map((n) => ({
    instrumentId: n.instrumentId,
    symbol: symbol(n.instrumentId),
    rank: n.rank ?? null,
    needed: n.needed,
    left: n.left,
    when: n.when === 'open' ? 'open' : 'close',
  }));
  const funded: EntryFundingPick[] = [];
  for (const p of stored.funded) {
    const m = missed.get(p.instrumentId);
    if (m)
      notFunded.push({
        instrumentId: p.instrumentId,
        symbol: symbol(p.instrumentId),
        rank: p.rank ?? null,
        needed: m.needed,
        left: m.left,
        when: 'open',
      });
    else
      funded.push({
        instrumentId: p.instrumentId,
        symbol: symbol(p.instrumentId),
        rank: p.rank ?? null,
      });
  }
  const byRank = (a: { rank: number | null }, b: { rank: number | null }) =>
    (a.rank ?? Infinity) - (b.rank ?? Infinity);
  return { funded: funded.sort(byRank), notFunded: notFunded.sort(byRank) };
}
