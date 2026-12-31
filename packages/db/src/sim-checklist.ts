import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Database, Transaction } from './client';
import { brokerConnections, simChecklistRuns } from './schema';

/**
 * N965 (ADR 0247): the simulator test checklist (v5 section 6, item 2), run
 * by the worker on a TradeStation SIM platform when its owner asks.
 */

export type SimChecklistOutcome = 'pass' | 'fail' | 'answered' | 'skipped';

export interface SimChecklistResult {
  /** Stable key of the item, e.g. limit_waits. */
  item: string;
  /** The question in words. */
  question: string;
  outcome: SimChecklistOutcome;
  /** What TradeStation did, in words. Never a token; account numbers masked. */
  detail: string;
}

export interface SimChecklistRun {
  id: string;
  platformId: string;
  state: 'waiting' | 'running' | 'done' | 'failed';
  results: SimChecklistResult[];
  message: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export class SimChecklistRefusedError extends Error {
  override name = 'SimChecklistRefusedError';
}

const columns = {
  id: simChecklistRuns.id,
  platformId: simChecklistRuns.platformId,
  state: simChecklistRuns.state,
  results: simChecklistRuns.results,
  message: simChecklistRuns.message,
  createdAt: simChecklistRuns.createdAt,
  startedAt: simChecklistRuns.startedAt,
  finishedAt: simChecklistRuns.finishedAt,
};

/**
 * Asks for a run on the owner's TradeStation SIM platform. One open run per
 * platform: asking again while one waits or runs returns that one.
 */
export async function requestSimChecklist(
  tx: Transaction,
  input: { userId: string; platformId: string },
): Promise<SimChecklistRun> {
  const [platform] = await tx
    .select({ provider: brokerConnections.provider, environment: brokerConnections.environment })
    .from(brokerConnections)
    .where(eq(brokerConnections.id, input.platformId));
  if (!platform) throw new SimChecklistRefusedError('No such platform');
  if (platform.provider !== 'tradestation' || platform.environment !== 'paper') {
    throw new SimChecklistRefusedError('The checklist runs on a TradeStation SIM platform only');
  }
  const [inserted] = await tx
    .insert(simChecklistRuns)
    .values({ userId: input.userId, platformId: input.platformId })
    .onConflictDoNothing()
    .returning(columns);
  if (inserted) return inserted as SimChecklistRun;
  const [open] = await tx
    .select(columns)
    .from(simChecklistRuns)
    .where(
      and(
        eq(simChecklistRuns.platformId, input.platformId),
        inArray(simChecklistRuns.state, ['waiting', 'running']),
      ),
    );
  if (!open) throw new Error('checklist run vanished');
  return open as SimChecklistRun;
}

export async function listSimChecklistRuns(
  tx: Transaction,
  platformId: string,
  limit = 10,
): Promise<SimChecklistRun[]> {
  const rows = await tx
    .select(columns)
    .from(simChecklistRuns)
    .where(eq(simChecklistRuns.platformId, platformId))
    .orderBy(desc(simChecklistRuns.createdAt))
    .limit(limit);
  return rows as SimChecklistRun[];
}

/** One run to do, across owners (a definer function: SIM platforms only). */
export async function claimSimChecklist(
  db: Database,
  leaseSeconds: number,
): Promise<{ runId: string; userId: string; platformId: string } | undefined> {
  const rows = await db.execute<{
    claimed_id: string;
    claimed_user: string;
    claimed_platform: string;
  }>(sql`select * from claim_sim_checklist(${leaseSeconds})`);
  const row = rows[0];
  return row
    ? { runId: row.claimed_id, userId: row.claimed_user, platformId: row.claimed_platform }
    : undefined;
}

/** Saves the results so far; with a final state, ends the run. */
export async function saveSimChecklist(
  tx: Transaction,
  runId: string,
  input: {
    results: readonly SimChecklistResult[];
    state?: 'done' | 'failed' | 'waiting';
    message?: string | undefined;
    now: Date;
  },
): Promise<void> {
  const finished = input.state === 'done' || input.state === 'failed';
  await tx
    .update(simChecklistRuns)
    .set({
      results: [...input.results],
      ...(input.state ? { state: input.state } : {}),
      ...(input.message !== undefined ? { message: input.message.slice(0, 500) } : {}),
      ...(finished ? { finishedAt: input.now, leaseExpiresAt: null } : {}),
      ...(input.state === 'waiting' ? { leaseExpiresAt: null } : {}),
    })
    .where(eq(simChecklistRuns.id, runId));
}
