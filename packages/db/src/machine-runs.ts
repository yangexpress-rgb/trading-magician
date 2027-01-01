import { and, asc, eq, sql } from 'drizzle-orm';
import type { Transaction } from './client';
import { machineCloseDecisions, strategyRuntimes, strategyTransitions } from './schema';
import { addDays, tradingDaysBetween } from '@tm/domain';
import { performanceTimeseries } from './performance-views';
import type { MachineCloseDecision, MachineRunState, VolTargetRunState } from './runtime';

/**
 * State-machine runs (state-machine brief v1.4 §2.4, §2.6, §2.9; ADR 0124
 * P3a): their transition records and the Start confirmation.
 */

export type TransitionOutcome =
  | 'switched_no_orders'
  | 'rebalancing'
  | 'done'
  | 'incomplete'
  | 'stuck'
  | 'superseded'
  // An options process's unit (ADR 0127, N422): what its position ended in.
  | 'expired'
  | 'assigned'
  | 'closed_early'
  | 'filled';

export interface TransitionInput {
  userId: string;
  runtimeId: string;
  seq: number;
  kind: 'start' | 'switch' | 'process';
  cycleId?: string | undefined;
  decidedOn: string;
  fromStateId: string | null;
  toStateId: string;
  rowId: string | null;
  why: unknown[];
  /** Start rows only (N523): how the replay entered the starting state. */
  entered?: TransitionEntered | undefined;
  outcome: TransitionOutcome;
  completedOn?: string | undefined;
}

/**
 * How the replay entered the state a run started in (N523, ADR 0147): the
 * close of its last switch, the state it left, the winning row and that row's
 * checks. `rowId` null is the fallback state, which no switch had left yet.
 */
export interface TransitionEntered {
  on: string;
  fromStateId: string | null;
  rowId: string | null;
  why: unknown[];
}

export async function insertTransition(tx: Transaction, t: TransitionInput): Promise<string> {
  const [row] = await tx
    .insert(strategyTransitions)
    .values({
      userId: t.userId,
      runtimeId: t.runtimeId,
      seq: t.seq,
      kind: t.kind,
      cycleId: t.cycleId ?? null,
      decidedOn: t.decidedOn,
      fromStateId: t.fromStateId,
      toStateId: t.toStateId,
      rowId: t.rowId,
      why: t.why,
      enteredOn: t.entered?.on ?? null,
      enteredFromStateId: t.entered?.fromStateId ?? null,
      enteredRowId: t.entered?.rowId ?? null,
      enteredWhy: t.entered ? t.entered.why : null,
      outcome: t.outcome,
      completedOn: t.completedOn ?? null,
      rounds: t.cycleId ? 1 : 0,
    })
    .returning({ id: strategyTransitions.id });
  if (!row) throw new Error('Failed to record the transition');
  return row.id;
}

/** The next free transition number of a run. */
export async function nextTransitionSeq(tx: Transaction, runtimeId: string): Promise<number> {
  const [row] = await tx
    .select({ max: sql<number | null>`max(${strategyTransitions.seq})` })
    .from(strategyTransitions)
    .where(eq(strategyTransitions.runtimeId, runtimeId));
  return Number(row?.max ?? 0) + 1;
}

export async function updateTransition(
  tx: Transaction,
  id: string,
  values: { outcome?: TransitionOutcome; rounds?: number; completedOn?: string },
): Promise<void> {
  await tx.update(strategyTransitions).set(values).where(eq(strategyTransitions.id, id));
}

export interface TransitionRecord {
  id: string;
  seq: number;
  kind: 'start' | 'switch' | 'process';
  cycleId: string | null;
  decidedOn: string;
  fromStateId: string | null;
  toStateId: string;
  rowId: string | null;
  why: unknown[];
  /** Start rows recorded since N523; null when not recorded. */
  entered: TransitionEntered | null;
  outcome: TransitionOutcome;
  rounds: number;
  completedOn: string | null;
}

/** A transition row's entering switch, when one was recorded (N523). */
export function enteredOf(r: {
  enteredOn: string | null;
  enteredFromStateId: string | null;
  enteredRowId: string | null;
  enteredWhy: unknown;
}): TransitionEntered | null {
  if (!r.enteredOn) return null;
  return {
    on: r.enteredOn,
    fromStateId: r.enteredFromStateId,
    rowId: r.enteredRowId,
    why: Array.isArray(r.enteredWhy) ? r.enteredWhy : [],
  };
}

/** A run's transitions, oldest first (§2.6). */
export async function listTransitions(
  tx: Transaction,
  runtimeId: string,
): Promise<TransitionRecord[]> {
  const rows = await tx
    .select()
    .from(strategyTransitions)
    .where(eq(strategyTransitions.runtimeId, runtimeId))
    .orderBy(asc(strategyTransitions.seq));
  return rows.map((r) => ({
    id: r.id,
    seq: r.seq,
    kind: r.kind as TransitionRecord['kind'],
    cycleId: r.cycleId,
    decidedOn: r.decidedOn,
    fromStateId: r.fromStateId,
    toStateId: r.toStateId,
    rowId: r.rowId,
    why: r.why as unknown[],
    entered: enteredOf(r),
    outcome: r.outcome as TransitionOutcome,
    rounds: r.rounds,
    completedOn: r.completedOn,
  }));
}

export class MachineStartError extends Error {
  constructor(
    public readonly code: 'not_found' | 'not_ready' | 'already_confirmed',
    message: string,
  ) {
    super(message);
    this.name = 'MachineStartError';
  }
}

/**
 * The person confirms Start after seeing the replay (§2.9): the run adopts
 * the replayed state, and its next pass places the Start rebalance. Refused
 * until the replay has a proposal, and once confirmed.
 */
export async function confirmMachineStart(
  tx: Transaction,
  runtimeId: string,
  now = new Date(),
  /** When given, the run must belong to this strategy. */
  strategyId?: string,
): Promise<MachineRunState> {
  const [row] = await tx
    .select({
      state: strategyRuntimes.state,
      status: strategyRuntimes.status,
      strategyId: strategyRuntimes.strategyId,
    })
    .from(strategyRuntimes)
    .where(eq(strategyRuntimes.id, runtimeId))
    .for('update');
  if (!row || row.status === 'stopped' || (strategyId && row.strategyId !== strategyId))
    throw new MachineStartError('not_found', 'Run not found');
  const machine = (row.state as { machine?: MachineRunState }).machine;
  if (!machine?.proposal)
    throw new MachineStartError(
      'not_ready',
      'The replay has not finished yet. Try again in a minute.',
    );
  if (machine.confirmedAt)
    throw new MachineStartError('already_confirmed', 'Start was already confirmed');
  await tx
    .update(strategyRuntimes)
    .set({
      state: sql`jsonb_set(${strategyRuntimes.state}, '{machine,confirmedAt}', to_jsonb(${now.getTime()}::bigint))`,
    })
    .where(and(eq(strategyRuntimes.id, runtimeId)));
  return { ...machine, confirmedAt: now.getTime() };
}

/** A run's machine state, for the run view (§5). */
export async function machineRunState(
  tx: Transaction,
  runtimeId: string,
): Promise<MachineRunState | undefined> {
  const [row] = await tx
    .select({ state: strategyRuntimes.state })
    .from(strategyRuntimes)
    .where(eq(strategyRuntimes.id, runtimeId));
  return (row?.state as { machine?: MachineRunState } | undefined)?.machine;
}

/** A vol-target run's decisions and rebalance in progress, for the run view (N994). */
export async function volTargetRunState(
  tx: Transaction,
  runtimeId: string,
): Promise<VolTargetRunState | undefined> {
  const [row] = await tx
    .select({ state: strategyRuntimes.state })
    .from(strategyRuntimes)
    .where(eq(strategyRuntimes.id, runtimeId));
  return (row?.state as { volTarget?: VolTargetRunState } | undefined)?.volTarget;
}

/** One stay in a state on paper (§2.6, ADR 0124 P3b). */
export interface PaperStay {
  stateId: string;
  /** The close it was entered on, or the day the run started trading. */
  from: string;
  /** The close that switched out of it, or today while still in it. */
  to: string;
  /** NYSE sessions from `from` to `to`. */
  sessions: number;
  /** The strategy's P/L over the stay, in dollars; null without valuations. */
  pnl: string | null;
  ongoing: boolean;
}

/**
 * A run's stays since it started trading (O269): the state path from the
 * Start confirmation on, each stay's P/L from the strategy's daily P/L series.
 * Replayed days before Start are not stays: nothing was held.
 */
export async function machineStays(
  tx: Transaction,
  runtimeId: string,
  today: string,
): Promise<PaperStay[]> {
  const [row] = await tx
    .select({ state: strategyRuntimes.state, strategyId: strategyRuntimes.strategyId })
    .from(strategyRuntimes)
    .where(eq(strategyRuntimes.id, runtimeId));
  const m = (row?.state as { machine?: MachineRunState } | undefined)?.machine;
  if (!row || !m?.startedOn) return [];
  const startedOn = m.startedOn;
  const before = [...m.switches].filter((s) => s.on <= startedOn);
  const startState = before.at(-1)?.toStateId ?? m.start.stateId;
  const path = [
    { on: startedOn, stateId: startState },
    ...m.switches.filter((s) => s.on > startedOn).map((s) => ({ on: s.on, stateId: s.toStateId })),
  ];
  const series = await performanceTimeseries(tx, {
    strategyIds: [row.strategyId],
    from: addDays(startedOn, -7),
  });
  const pnlAt = (date: string): number | null => {
    let v: number | null = null;
    for (const p of series.points) {
      if (p.date > date) break;
      v = Number(p.pnl);
    }
    return v;
  };
  return path.map((p, i) => {
    const next = path[i + 1];
    const to = next?.on ?? today;
    const a = pnlAt(p.on);
    const b = pnlAt(to);
    return {
      stateId: p.stateId,
      from: p.on,
      to,
      sessions: Math.max(0, tradingDaysBetween(p.on, to)),
      pnl: a === null && b === null ? null : ((b ?? 0) - (a ?? 0)).toFixed(2),
      ongoing: !next,
    };
  });
}

/**
 * Keeps each close's decision (N619): one row per run and close; a close
 * already kept is left as it was (the worker decides each close once).
 */
export async function recordCloseDecisions(
  tx: Transaction,
  userId: string,
  runtimeId: string,
  decisions: readonly MachineCloseDecision[],
): Promise<void> {
  if (decisions.length === 0) return;
  await tx
    .insert(machineCloseDecisions)
    .values(
      decisions.map((d) => ({
        userId,
        runtimeId,
        decidedOn: d.on,
        fromStateId: d.fromStateId,
        stateId: d.stateId,
        kind: d.kind,
        reason: d.reason ?? null,
        rowId: d.rowId,
        rows: d.rows,
        provenance: d.provenance ?? null,
      })),
    )
    .onConflictDoNothing({
      target: [machineCloseDecisions.runtimeId, machineCloseDecisions.decidedOn],
    });
}

/** A kept close decision and when it was kept (the worker's decision time for older ones). */
export type KeptCloseDecision = MachineCloseDecision & { keptAt: string };

/** A run's kept close decisions, newest close first (N619). */
export async function listCloseDecisions(
  tx: Transaction,
  runtimeId: string,
): Promise<KeptCloseDecision[]> {
  const rows = await tx
    .select()
    .from(machineCloseDecisions)
    .where(eq(machineCloseDecisions.runtimeId, runtimeId))
    .orderBy(sql`${machineCloseDecisions.decidedOn} desc`);
  return rows.map((r) => ({
    on: r.decidedOn,
    fromStateId: r.fromStateId,
    stateId: r.stateId,
    kind: r.kind as MachineCloseDecision['kind'],
    reason: (r.reason ?? undefined) as MachineCloseDecision['reason'],
    rowId: r.rowId,
    rows: r.rows as MachineCloseDecision['rows'],
    provenance: (r.provenance ?? null) as MachineCloseDecision['provenance'],
    keptAt: r.createdAt.toISOString(),
  }));
}
