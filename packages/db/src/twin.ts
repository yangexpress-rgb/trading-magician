import { isTradingDay, nextTradingDay, nyDate } from '@tm/domain';
import Decimal from 'decimal.js';
import { and, asc, desc, eq, inArray, isNull, or, gte, lte } from 'drizzle-orm';
import type { Transaction } from './client';
import { instruments, orderIntents, strategyRuntimes } from './schema';

/**
 * N963 (v5 §4 measure 4, §3 item 8): a live run's dry run against its Alpaca
 * paper twin, the same strategy run on paper. Decisions and orders are
 * compared, never fills. A dry run is ready when it has 5 trading days with
 * no unexplained difference and at least one entry and one exit.
 */

export const DRY_RUN_CLEAN_DAYS = 5;

export interface TwinDecision {
  phase: string;
  symbol: string;
  side: string;
  quantity: string;
  cycleId: string;
}

export interface TwinDifference {
  key: string;
  kind: 'only_dry_run' | 'only_twin' | 'quantity';
  dryRun: string;
  twin: string;
  /** Set when the difference is explained, in words; such a day still counts as clean. */
  explained?: string | undefined;
}

export interface TwinDay {
  day: string;
  dryRun: TwinDecision[];
  twin: TwinDecision[];
  differences: TwinDifference[];
  /** A finished trading day whose every difference is explained. */
  clean: boolean;
  finished: boolean;
}

export interface TwinReport {
  runtimeId: string;
  twinRuntimeId: string | null;
  startedOn: string;
  days: TwinDay[];
  cleanDays: number;
  entries: number;
  exits: number;
  ready: boolean;
}

const keyOf = (d: Pick<TwinDecision, 'phase' | 'symbol' | 'side'>) =>
  `${d.phase} ${d.side} ${d.symbol}`;

/**
 * One day's comparison. A twin exit of a holding it had before the dry run
 * began is explained: the dry run's shadow book starts empty.
 */
export function compareTwinDay(input: {
  day: string;
  dryRun: TwinDecision[];
  twin: TwinDecision[];
  /** Cycles the twin opened before the dry run began. */
  twinCyclesBefore: ReadonlySet<string>;
  finished: boolean;
}): TwinDay {
  const sum = (list: TwinDecision[]) => {
    const out = new Map<string, Decimal>();
    for (const d of list) out.set(keyOf(d), (out.get(keyOf(d)) ?? new Decimal(0)).plus(d.quantity));
    return out;
  };
  const a = sum(input.dryRun);
  const b = sum(input.twin);
  const differences: TwinDifference[] = [];
  for (const key of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const qa = a.get(key);
    const qb = b.get(key);
    if (qa && qb && qa.equals(qb)) continue;
    const kind = !qb ? 'only_dry_run' : !qa ? 'only_twin' : 'quantity';
    const fromBefore =
      kind === 'only_twin' &&
      input.twin
        .filter((d) => keyOf(d) === key)
        .every((d) => d.phase !== 'entry' && input.twinCyclesBefore.has(d.cycleId));
    differences.push({
      key,
      kind,
      dryRun: qa?.toString() ?? '0',
      twin: qb?.toString() ?? '0',
      ...(fromBefore
        ? { explained: 'The twin held this before the dry run began; the dry run starts empty' }
        : {}),
    });
  }
  return {
    day: input.day,
    dryRun: input.dryRun,
    twin: input.twin,
    differences,
    finished: input.finished,
    clean: input.finished && differences.every((d) => d.explained),
  };
}

/** The dry run's report against its twin; undefined when the run is not a dry run. */
export async function dryRunTwinReport(
  tx: Transaction,
  runtimeId: string,
  now: Date,
): Promise<TwinReport | undefined> {
  const [run] = await tx.select().from(strategyRuntimes).where(eq(strategyRuntimes.id, runtimeId));
  if (!run || run.mode !== 'live' || !run.dryRun) return undefined;
  const until = run.stoppedAt ?? now;
  // The twin: the same strategy on paper, running across the dry run's start, the newest first.
  const [twin] = await tx
    .select({ id: strategyRuntimes.id })
    .from(strategyRuntimes)
    .where(
      and(
        eq(strategyRuntimes.strategyId, run.strategyId),
        eq(strategyRuntimes.mode, 'paper'),
        lte(strategyRuntimes.startedAt, until),
        or(isNull(strategyRuntimes.stoppedAt), gte(strategyRuntimes.stoppedAt, run.startedAt)),
      ),
    )
    .orderBy(desc(strategyRuntimes.startedAt))
    .limit(1);
  const ids = twin ? [run.id, twin.id] : [run.id];
  const rows = await tx
    .select({
      runtimeId: orderIntents.runtimeId,
      phase: orderIntents.phase,
      side: orderIntents.side,
      quantity: orderIntents.quantity,
      cycleId: orderIntents.cycleId,
      createdAt: orderIntents.createdAt,
      attempt: orderIntents.attempt,
      symbol: instruments.symbol,
    })
    .from(orderIntents)
    .innerJoin(instruments, eq(instruments.id, orderIntents.instrumentId))
    .where(and(inArray(orderIntents.runtimeId, ids), eq(orderIntents.source, 'strategy')))
    .orderBy(asc(orderIntents.createdAt));
  // A retried order is the same decision: only its first attempt counts.
  const decisions = rows.filter((r) => r.attempt === 1);
  const twinCyclesBefore = new Set(
    decisions
      .filter((r) => r.runtimeId !== run.id && r.phase === 'entry' && r.createdAt < run.startedAt)
      .map((r) => r.cycleId),
  );
  const startedOn = nyDate(run.startedAt);
  const today = nyDate(now);
  const days: TwinDay[] = [];
  let day = isTradingDay(startedOn) ? startedOn : nextTradingDay(startedOn);
  const last = nyDate(until);
  while (day <= last) {
    const on = (id: string) =>
      decisions
        .filter((r) => r.runtimeId === id && nyDate(r.createdAt) === day)
        .map((r) => ({
          phase: r.phase,
          symbol: r.symbol,
          side: r.side,
          quantity: r.quantity,
          cycleId: r.cycleId,
        }));
    days.push(
      compareTwinDay({
        day,
        dryRun: on(run.id),
        twin: twin ? on(twin.id) : [],
        twinCyclesBefore,
        // The first day counts only from a start before the open; today is not over.
        finished: day < today && !(day === startedOn && startedLate(run.startedAt)),
      }),
    );
    day = nextTradingDay(day);
  }
  const mine = decisions.filter((r) => r.runtimeId === run.id);
  const entries = mine.filter((r) => r.phase === 'entry').length;
  const exits = mine.filter((r) => r.phase !== 'entry').length;
  const cleanDays = twin ? days.filter((d) => d.clean).length : 0;
  return {
    runtimeId: run.id,
    twinRuntimeId: twin?.id ?? null,
    startedOn,
    days,
    cleanDays,
    entries,
    exits,
    ready: !!twin && cleanDays >= DRY_RUN_CLEAN_DAYS && entries > 0 && exits > 0,
  };
}

/** A start after 9:30 New York leaves that day's decisions incomplete. */
function startedLate(at: Date): boolean {
  const ny = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
  return ny > '09:30';
}
