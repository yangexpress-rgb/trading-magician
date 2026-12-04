import { cycleResults, nyDate, type CycleResult } from '@tm/domain';
import { eq, inArray } from 'drizzle-orm';
import type Decimal from 'decimal.js';
import type { Transaction } from './client';
import { loadLedger } from './performance';
import { strategyCycles, strategyRuntimes } from './schema';

/**
 * What a cycle came to, read from the ledger (cycle-records brief v0.2 §3.4,
 * §3.5): `completed` once it opened something and every lot it opened has
 * closed, whatever `strategy_cycle.status` says (a Wheel's one cycle stays
 * open after a stop; a state machine's transition cycle is closed while its
 * lots are still held). `active` while it holds something or its Entry filled
 * and the position is open or exiting; `entering` while its Entry orders still
 * work; `rejected` when it ended with nothing filled. A cycle the worker closed
 * that never filled anything, or a stopped run's cycle that filled nothing, has no outcome.
 */
export type CycleOutcome = 'completed' | 'active' | 'rejected' | 'entering';

export interface CycleOutcomeRow {
  id: string;
  runtimeId: string;
  seq: number;
  status: string;
  outcome: CycleOutcome | null;
  entryTriggeredAt: Date;
  /** The ledger's close for a completed cycle; the cycle row's own close otherwise. */
  closedAt: Date | null;
  /** The ledger's figures, net of every fee Performance counts (N541); absent with no fills. */
  result: CycleResult | undefined;
}

export function outcomeOf(
  status: string,
  result: Pick<CycleResult, 'closedAt'> | undefined,
  runStopped = false,
): CycleOutcome | null {
  if (result?.closedAt) return 'completed';
  if (status === 'aborted') return 'rejected';
  // A stopped run's cycle that filled nothing holds nothing and will never
  // enter: neither Active nor Completed (Yong, 2026-12-04; a Wheel's one
  // cycle stays open after a stop).
  if (runStopped && !result) return null;
  if (status === 'entry_working') return 'entering';
  if (status === 'open' || status === 'exit_working' || result) return 'active';
  return null;
}

/** Every cycle of these runs with its ledger outcome and figures. */
export async function cycleOutcomes(
  tx: Transaction,
  runtimeIds: readonly string[],
): Promise<CycleOutcomeRow[]> {
  if (runtimeIds.length === 0) return [];
  const [rows, { ledger }] = await Promise.all([
    tx
      .select({
        id: strategyCycles.id,
        runtimeId: strategyCycles.runtimeId,
        seq: strategyCycles.seq,
        status: strategyCycles.status,
        entryTriggeredAt: strategyCycles.entryTriggeredAt,
        closedAt: strategyCycles.closedAt,
        runStatus: strategyRuntimes.status,
      })
      .from(strategyCycles)
      .innerJoin(strategyRuntimes, eq(strategyRuntimes.id, strategyCycles.runtimeId))
      .where(inArray(strategyCycles.runtimeId, [...runtimeIds])),
    loadLedger(tx, { runtimeIds }),
  ]);
  const results = new Map(cycleResults(ledger).map((r) => [r.cycleId, r]));
  return rows.map(({ runStatus, ...c }) => {
    const result = results.get(c.id);
    const outcome = outcomeOf(c.status, result, runStatus === 'stopped');
    return {
      ...c,
      outcome,
      closedAt: outcome === 'completed' ? (result?.closedAt ?? c.closedAt) : c.closedAt,
      result,
    };
  });
}

export interface RunCycleFigures {
  completed: number;
  active: number;
  rejected: number;
  entering: number;
  completedToday: number;
  rejectedToday: number;
  realized: Decimal | null;
  wins: number;
  lastEntryAt: Date | null;
}

/** One run's counts (N280, N326, N329) and Realized P/L and wins (N304), from the ledger. */
export function runCycleFigures(
  rows: readonly CycleOutcomeRow[],
  today: string,
): Map<string, RunCycleFigures> {
  const out = new Map<string, RunCycleFigures>();
  for (const c of rows) {
    let f = out.get(c.runtimeId);
    if (!f) {
      f = {
        completed: 0,
        active: 0,
        rejected: 0,
        entering: 0,
        completedToday: 0,
        rejectedToday: 0,
        realized: null,
        wins: 0,
        lastEntryAt: null,
      };
      out.set(c.runtimeId, f);
    }
    if (!f.lastEntryAt || c.entryTriggeredAt > f.lastEntryAt) f.lastEntryAt = c.entryTriggeredAt;
    const onToday = c.closedAt !== null && nyDate(c.closedAt) === today;
    if (c.outcome === 'completed' && c.result) {
      f.completed += 1;
      if (onToday) f.completedToday += 1;
      f.realized = f.realized ? f.realized.plus(c.result.net) : c.result.net;
      if (c.result.net.gt(0)) f.wins += 1;
    } else if (c.outcome === 'rejected') {
      f.rejected += 1;
      if (onToday) f.rejectedToday += 1;
    } else if (c.outcome === 'entering') f.entering += 1;
    else if (c.outcome === 'active') f.active += 1;
  }
  return out;
}

/** Net as a % of the cycle's capital, to two places, as Performance's Trades has it. */
export function returnPctOf(r: Pick<CycleResult, 'net' | 'capital'>): string | null {
  return r.capital.isZero() ? null : r.net.div(r.capital).times(100).toFixed(2);
}
