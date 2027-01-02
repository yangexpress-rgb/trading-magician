import {
  marketTradeRows,
  scoreWhatIf,
  type MarketBar,
  type WhatIfRun,
  type WhatIfScore,
} from '@tm/backtest';
import { nyDate } from '@tm/domain';
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { recordAudit } from './audit';
import type { Transaction } from './client';
import { loadMarketComparisonWork, type MarketComparisonWork } from './market-comparison';
import type { ResearchTx } from './research';
import { auditEvents, backtestRuns, strategies, strategyTries } from './schema';
import { StrategyError } from './strategies';

/**
 * N1006 (ADR 0267, Strategy Tune 2a): the tries ledger and "What if". A try is one stated
 * change: a copy of a strategy, tried against it. Both run once as whole runs over the same
 * window; the worker scores the copy when both are set against the market (`scoreTriesOf`).
 * A try is counted when it is started, whatever it scores, and stays counted when its copy is
 * deleted.
 */

export type TryStatus = 'running' | 'scored' | 'failed' | 'recorded';
/** `try`: a declared change, counted; `diagnosis`: a look that changed nothing. */
export type TryPurpose = 'try' | 'diagnosis';

export interface StrategyTry {
  id: string;
  kind: 'what_if' | 'study';
  purpose: TryPurpose;
  /** Counted as a try: a declared try that saw a result (a What if refused before any of its
   * runs gave one saw nothing and is not counted). */
  counted: boolean;
  change: string;
  status: TryStatus;
  /** Years a hand-entered look read (null for a What if: its runs say). */
  years: number[] | null;
  outcome: string | null;
  baseStrategyId: string;
  baseNumber: string | null;
  baseName: string | null;
  candidateStrategyId: string | null;
  candidateNumber: string | null;
  candidateName: string | null;
  baseRunId: string | null;
  candidateRunId: string | null;
  score: WhatIfScore | null;
  failure: string | null;
  createdAt: string;
  scoredAt: string | null;
}

export interface TriesLedger {
  /** Tries against this strategy, and tries this strategy is the copy of; newest first. */
  tries: StrategyTry[];
  /**
   * Declared tries counted against the strategy the ledger is read for (as the current
   * version): the count the search's deflation and overfitting checks use.
   */
  count: number;
  /** Diagnosis looks at it: they count toward seen years, not toward tries. */
  looks: number;
  /** Calendar years any completed back test of this strategy or its tried copies read. */
  seenYears: number[];
}

/** The strategy a copy was made from, as the copy's audit trail records it. */
export async function copiedFromOf(tx: Transaction, strategyId: string): Promise<string | null> {
  const [row] = await tx
    .select({ source: sql<string | null>`${auditEvents.context} ->> 'sourceId'` })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.action, 'strategy.duplicated'),
        eq(auditEvents.resourceType, 'strategy'),
        eq(auditEvents.resourceId, strategyId),
      ),
    )
    .orderBy(desc(auditEvents.occurredAt))
    .limit(1);
  return row?.source ?? null;
}

/** Records a started "What if" with its two queued runs. */
export async function insertWhatIf(
  tx: Transaction,
  userId: string,
  input: {
    baseStrategyId: string;
    baseVersionId: string;
    baseRunId: string;
    candidateStrategyId: string;
    candidateVersionId: string;
    candidateRunId: string;
    change: string;
  },
): Promise<string> {
  const [row] = await tx
    .insert(strategyTries)
    .values({ userId, kind: 'what_if', status: 'running', ...input })
    .returning({ id: strategyTries.id });
  if (!row) throw new Error('Failed to record the try');
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'strategy.what_if',
    resourceType: 'strategy',
    resourceId: input.candidateStrategyId,
    context: {
      tryId: row.id,
      baseStrategyId: input.baseStrategyId,
      baseRunId: input.baseRunId,
      candidateRunId: input.candidateRunId,
    },
  });
  return row.id;
}

/**
 * A try or look made outside the app (a study, or runs on a scratch copy), entered by hand;
 * it has no copy or runs of its own, so its years are kept with it.
 */
export async function recordStudyTry(
  tx: Transaction,
  userId: string,
  input: {
    baseStrategyId: string;
    change: string;
    purpose?: TryPurpose;
    years?: readonly number[] | undefined;
    outcome?: string | null | undefined;
  },
): Promise<string> {
  const purpose = input.purpose ?? 'try';
  const [row] = await tx
    .insert(strategyTries)
    .values({
      userId,
      kind: 'study',
      status: 'recorded',
      purpose,
      baseStrategyId: input.baseStrategyId,
      change: input.change,
      years: input.years?.length ? [...new Set(input.years)].sort((a, b) => a - b) : null,
      outcome: input.outcome?.trim() || null,
    })
    .returning({ id: strategyTries.id });
  if (!row) throw new Error('Failed to record the try');
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'strategy.try_recorded',
    resourceType: 'strategy',
    resourceId: input.baseStrategyId,
    context: { tryId: row.id, purpose },
  });
  return row.id;
}

const runEnded = sql`${backtestRuns.status} in ('failed', 'canceled')`;

/** Marks running tries whose run failed or was canceled; each stays counted. */
async function failEnded(tx: Transaction, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const ended = await tx
    .select({ runId: backtestRuns.id, status: backtestRuns.status })
    .from(backtestRuns)
    .where(and(inArray(backtestRuns.id, [...ids]), runEnded));
  for (const r of ended)
    await tx
      .update(strategyTries)
      .set({
        status: 'failed',
        failure: `A run of this try ${r.status === 'canceled' ? 'was canceled' : 'failed'}`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(strategyTries.status, 'running'),
          or(eq(strategyTries.baseRunId, r.runId), eq(strategyTries.candidateRunId, r.runId)),
        ),
      );
}

/** The ledger as the strategy page and the agents read it. */
export async function listTries(tx: Transaction, strategyId: string): Promise<TriesLedger> {
  const base = strategies;
  const rows = await tx
    .select({
      id: strategyTries.id,
      kind: strategyTries.kind,
      purpose: strategyTries.purpose,
      years: strategyTries.years,
      outcome: strategyTries.outcome,
      change: strategyTries.change,
      status: strategyTries.status,
      baseStrategyId: strategyTries.baseStrategyId,
      candidateStrategyId: strategyTries.candidateStrategyId,
      baseRunId: strategyTries.baseRunId,
      candidateRunId: strategyTries.candidateRunId,
      score: strategyTries.score,
      failure: strategyTries.failure,
      createdAt: strategyTries.createdAt,
      scoredAt: strategyTries.scoredAt,
    })
    .from(strategyTries)
    .where(
      or(
        eq(strategyTries.baseStrategyId, strategyId),
        eq(strategyTries.candidateStrategyId, strategyId),
      ),
    )
    .orderBy(desc(strategyTries.createdAt));
  const running = rows.filter((r) => r.status === 'running');
  await failEnded(
    tx,
    running.flatMap((r) => [r.baseRunId, r.candidateRunId].filter((x): x is string => !!x)),
  );
  const ids = [
    ...new Set(
      rows
        .flatMap((r) => [r.baseStrategyId, r.candidateStrategyId])
        .filter((x): x is string => !!x),
    ),
  ];
  const names = new Map(
    ids.length
      ? (
          await tx
            .select({ id: base.id, number: base.labNumber, name: base.name })
            .from(base)
            .where(and(inArray(base.id, ids), isNull(base.deletedAt)))
        ).map((s) => [s.id, s])
      : [],
  );
  const failedNow = new Set(
    running.length
      ? (
          await tx
            .select({ id: strategyTries.id })
            .from(strategyTries)
            .where(
              and(
                inArray(
                  strategyTries.id,
                  running.map((r) => r.id),
                ),
                eq(strategyTries.status, 'failed'),
              ),
            )
        ).map((r) => r.id)
      : [],
  );
  // A What if that failed before either of its runs gave a result saw nothing, so it is not
  // a try (owner, 2 Jan 2027): it stays in the ledger, marked not counted.
  const failedRuns = rows
    .filter((r) => r.kind === 'what_if' && (r.status === 'failed' || failedNow.has(r.id)))
    .flatMap((r) => [r.baseRunId, r.candidateRunId].filter((x): x is string => !!x));
  const completed = new Set(
    failedRuns.length
      ? (
          await tx
            .select({ id: backtestRuns.id })
            .from(backtestRuns)
            .where(and(inArray(backtestRuns.id, failedRuns), eq(backtestRuns.status, 'completed')))
        ).map((r) => r.id)
      : [],
  );
  const sawNothing = (r: (typeof rows)[number]) =>
    r.kind === 'what_if' &&
    (r.status === 'failed' || failedNow.has(r.id)) &&
    ![r.baseRunId, r.candidateRunId].some((x) => x && completed.has(x));
  const tries = rows.map((r) => ({
    id: r.id,
    counted: r.purpose === 'try' && !sawNothing(r),
    kind: r.kind as StrategyTry['kind'],
    purpose: r.purpose as TryPurpose,
    years: r.years ?? null,
    outcome: r.outcome,
    change: r.change,
    status: (failedNow.has(r.id) ? 'failed' : r.status) as TryStatus,
    baseStrategyId: r.baseStrategyId,
    baseNumber: names.get(r.baseStrategyId)?.number ?? null,
    baseName: names.get(r.baseStrategyId)?.name ?? null,
    candidateStrategyId: r.candidateStrategyId,
    candidateNumber: r.candidateStrategyId
      ? (names.get(r.candidateStrategyId)?.number ?? null)
      : null,
    candidateName: r.candidateStrategyId ? (names.get(r.candidateStrategyId)?.name ?? null) : null,
    baseRunId: r.baseRunId,
    candidateRunId: r.candidateRunId,
    score: (r.score as WhatIfScore | null) ?? null,
    failure: failedNow.has(r.id) ? 'A run of this try failed or was canceled' : r.failure,
    createdAt: r.createdAt.toISOString(),
    scoredAt: r.scoredAt?.toISOString() ?? null,
  }));
  const family = [
    strategyId,
    ...rows
      .filter((r) => r.baseStrategyId === strategyId && r.candidateStrategyId)
      .map((r) => r.candidateStrategyId as string),
  ];
  const own = rows.filter((r) => r.baseStrategyId === strategyId);
  const handYears = own.flatMap((r) => r.years ?? []);
  return {
    tries,
    count: own.filter((r) => r.purpose === 'try' && !sawNothing(r)).length,
    looks: own.filter((r) => r.purpose === 'diagnosis').length,
    seenYears: [...new Set([...(await seenYears(tx, family)), ...handYears])].sort((a, b) => a - b),
  };
}

/** Years read by completed back tests of these strategies (their dates, not warm-up). */
export async function seenYears(
  tx: Transaction,
  strategyIds: readonly string[],
): Promise<number[]> {
  if (strategyIds.length === 0) return [];
  const spans = await tx
    .select({
      from: sql<string>`${backtestRuns.inputs} ->> 'from'`,
      to: sql<string>`${backtestRuns.inputs} ->> 'to'`,
    })
    .from(backtestRuns)
    .where(
      and(inArray(backtestRuns.strategyId, [...strategyIds]), eq(backtestRuns.status, 'completed')),
    );
  const years = new Set<number>();
  for (const s of spans) {
    const a = Number(s.from?.slice(0, 4));
    const b = Number(s.to?.slice(0, 4));
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    for (let y = a; y <= b; y++) years.add(y);
  }
  return [...years].sort((x, y) => x - y);
}

/** Running tries that wait on this run. */
export async function triesWaitingOn(
  tx: Transaction,
  runId: string,
): Promise<{ id: string; baseRunId: string; candidateRunId: string }[]> {
  const rows = await tx
    .select({
      id: strategyTries.id,
      baseRunId: strategyTries.baseRunId,
      candidateRunId: strategyTries.candidateRunId,
    })
    .from(strategyTries)
    .where(
      and(
        eq(strategyTries.status, 'running'),
        or(eq(strategyTries.baseRunId, runId), eq(strategyTries.candidateRunId, runId)),
      ),
    );
  return rows.filter(
    (r): r is { id: string; baseRunId: string; candidateRunId: string } =>
      r.baseRunId !== null && r.candidateRunId !== null,
  );
}

/** Whether a run is completed and set against the market (its trades' SPY windows are known). */
export async function runCompared(tx: Transaction, runId: string): Promise<boolean> {
  const [row] = await tx
    .select({ ok: sql<boolean>`${backtestRuns.vsMarket} is not null` })
    .from(backtestRuns)
    .where(and(eq(backtestRuns.id, runId), eq(backtestRuns.status, 'completed')));
  return row?.ok ?? false;
}

/** The run's equity at each step, by New York day (the last point of each day). */
export async function runEquity(tx: Transaction, runId: string): Promise<WhatIfRun['equity']> {
  const [row] = await tx
    .select({
      equity: sql<{ time: string; equity: string }[] | null>`(
        select coalesce(jsonb_agg(jsonb_build_object('time', p ->> 'time', 'equity', p ->> 'equity')), '[]'::jsonb)
        from jsonb_array_elements(${backtestRuns.result} -> 'equity') p)`,
    })
    .from(backtestRuns)
    .where(eq(backtestRuns.id, runId));
  const byDay = new Map<string, number>();
  for (const p of row?.equity ?? []) byDay.set(nyDate(p.time), Number(p.equity));
  return [...byDay].map(([day, equity]) => ({ day, equity }));
}

/** Both runs' trades beside SPY and their equity, ready for `scoreWhatIf`. */
export function whatIfRun(
  work: MarketComparisonWork,
  equity: WhatIfRun['equity'],
  spy: readonly MarketBar[],
): WhatIfRun {
  return {
    trades: marketTradeRows({
      trades: work.trades,
      fills: work.fills,
      spy,
      from: work.inputs.from,
      to: work.inputs.to,
    }),
    equity,
    initialCapital: Number(work.inputs.initialCapital),
  };
}

/**
 * Scores the tries that wait on `runId` once both of their runs are set against the market.
 * `spyBars` reads SPY over a window (the worker's feed). Returns the tries scored.
 */
export async function scoreTriesOf(
  tx: Transaction,
  runId: string,
  spyBars: (from: string, to: string) => Promise<MarketBar[]>,
  research?: ResearchTx,
): Promise<string[]> {
  const scored: string[] = [];
  for (const t of await triesWaitingOn(tx, runId)) {
    if (!(await runCompared(tx, t.baseRunId)) || !(await runCompared(tx, t.candidateRunId)))
      continue;
    const [base, candidate] = await Promise.all([
      loadMarketComparisonWork(tx, t.baseRunId, research),
      loadMarketComparisonWork(tx, t.candidateRunId, research),
    ]);
    if (!base || !candidate) continue;
    const from =
      base.inputs.from < candidate.inputs.from ? base.inputs.from : candidate.inputs.from;
    const to = base.inputs.to > candidate.inputs.to ? base.inputs.to : candidate.inputs.to;
    const spy = await spyBars(from, to);
    const score = scoreWhatIf(
      whatIfRun(base, await runEquity(tx, t.baseRunId), spy),
      whatIfRun(candidate, await runEquity(tx, t.candidateRunId), spy),
      { from: base.inputs.from, to: base.inputs.to },
    );
    await tx
      .update(strategyTries)
      .set({ status: 'scored', score, scoredAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(strategyTries.id, t.id), eq(strategyTries.status, 'running')));
    scored.push(t.id);
  }
  return scored;
}

/** Refuses a base and copy that can't be compared. */
export function whatIfProblem(input: {
  baseId: string;
  candidateId: string;
  baseKind: string;
  candidateKind: string;
}): string | null {
  if (input.baseId === input.candidateId)
    return 'A change is tried on a copy: duplicate this strategy, change the copy, and score the copy against it';
  if (input.baseKind !== input.candidateKind)
    return 'The copy and the strategy it is tried against must be the same kind of strategy';
  return null;
}

export { StrategyError };

/** Marks the tries that wait on `runId` failed, with why (a scoring error); each stays counted. */
export async function failTriesOf(tx: Transaction, runId: string, why: string): Promise<void> {
  await tx
    .update(strategyTries)
    .set({ status: 'failed', failure: why.slice(0, 500), updatedAt: sql`now()` })
    .where(
      and(
        eq(strategyTries.status, 'running'),
        or(eq(strategyTries.baseRunId, runId), eq(strategyTries.candidateRunId, runId)),
      ),
    );
}
