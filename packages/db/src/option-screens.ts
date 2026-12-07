import type { AtmIvBasis, IvRvScreenOutput } from '@tm/domain';
import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import type { Database, Transaction } from './client';
import { optionDailySignals, optionScreenRuns } from './schema';

/**
 * The IV/RV premium-selling screen's reads and writes (N644, ADR 0172). The
 * signal rows it reads are in the Core Store (the numbers strategies see);
 * its daily output lives in the Research Store.
 */

type Db = Database | Transaction;

const num = (v: string | null): number | null => (v === null ? null : Number(v));

export interface StoredSignalForScreen {
  iv30: number | null;
  ivPercentile: number | null;
  ivRvRatio: number | null;
  termStructure: number | null;
  skew30d: number | null;
  ivBasis: AtmIvBasis | null;
}

/** Every underlying's stored signal row for one day. */
export async function optionSignalsOn(
  db: Db,
  date: string,
): Promise<Map<string, StoredSignalForScreen>> {
  const rows = await db
    .select({
      underlyingId: optionDailySignals.underlyingId,
      iv30: optionDailySignals.iv30,
      ivPercentile: optionDailySignals.ivPercentile252d,
      ivRvRatio: optionDailySignals.ivRvRatio,
      termStructure: optionDailySignals.termStructure,
      skew30d: optionDailySignals.skew30d,
      ivBasis: optionDailySignals.ivBasis,
    })
    .from(optionDailySignals)
    .where(eq(optionDailySignals.asOfDate, date));
  return new Map(
    rows.map((r) => [
      r.underlyingId,
      {
        iv30: num(r.iv30),
        ivPercentile: num(r.ivPercentile),
        ivRvRatio: num(r.ivRvRatio),
        termStructure: num(r.termStructure),
        skew30d: num(r.skew30d),
        ivBasis: r.ivBasis === 'primary' || r.ivBasis === 'fallback' ? r.ivBasis : null,
      },
    ]),
  );
}

/** Days with an IV30 between two dates (inclusive), per underlying, recorded and rebuilt apart. */
export async function ivHistoryDepth(
  db: Db,
  from: string,
  to: string,
): Promise<Map<string, { recorded: number; rebuilt: number }>> {
  const rows = await db
    .select({
      underlyingId: optionDailySignals.underlyingId,
      recorded: sql<number>`count(*) filter (where ${optionDailySignals.source} = 'recorded')::int`,
      rebuilt: sql<number>`count(*) filter (where ${optionDailySignals.source} = 'rebuilt')::int`,
    })
    .from(optionDailySignals)
    .where(
      and(
        gte(optionDailySignals.asOfDate, from),
        lte(optionDailySignals.asOfDate, to),
        sql`${optionDailySignals.iv30} is not null`,
      ),
    )
    .groupBy(optionDailySignals.underlyingId);
  return new Map(
    rows.map((r) => [r.underlyingId, { recorded: Number(r.recorded), rebuilt: Number(r.rebuilt) }]),
  );
}

/** Stores a scan day's output, replacing the day's earlier one. */
export async function saveOptionScreenRun(
  research: Db,
  run: { screen: string; scanDate: string; output: IvRvScreenOutput; madeAt: Date },
) {
  await research
    .insert(optionScreenRuns)
    .values(run)
    .onConflictDoUpdate({
      target: [optionScreenRuns.screen, optionScreenRuns.scanDate],
      set: { output: run.output, madeAt: run.madeAt },
    });
}

/** The scan days already stored for a screen on or after `since`. */
export async function optionScreenDays(
  research: Db,
  screen: string,
  since: string,
): Promise<Set<string>> {
  const rows = await research
    .select({ day: optionScreenRuns.scanDate })
    .from(optionScreenRuns)
    .where(and(eq(optionScreenRuns.screen, screen), gte(optionScreenRuns.scanDate, since)));
  return new Set(rows.map((r) => r.day));
}

export interface OptionScreenRunSummary {
  scanDate: string;
  madeAt: Date;
  universe: number;
  ranked: number;
  qualifiers: number;
  nearMisses: number;
  unranked: number;
  noReading: number;
}

/** A screen's stored days, newest first, with the counts the list shows. */
export async function listOptionScreenRuns(
  research: Db,
  screen: string,
  limit = 60,
): Promise<OptionScreenRunSummary[]> {
  const o = optionScreenRuns.output;
  const rows = await research
    .select({
      scanDate: optionScreenRuns.scanDate,
      madeAt: optionScreenRuns.madeAt,
      universe: sql<number>`(${o}->>'universe')::int`,
      ranked: sql<number>`(${o}->>'ranked')::int`,
      qualifiers: sql<number>`(${o}->>'qualifierCount')::int`,
      nearMisses: sql<number>`jsonb_array_length(${o}->'nearMisses')`,
      unranked: sql<number>`jsonb_array_length(${o}->'unranked')`,
      noReading: sql<number>`jsonb_array_length(${o}->'noReading')`,
    })
    .from(optionScreenRuns)
    .where(eq(optionScreenRuns.screen, screen))
    .orderBy(desc(optionScreenRuns.scanDate))
    .limit(limit);
  return rows.map((r) => ({
    ...r,
    universe: Number(r.universe),
    ranked: Number(r.ranked),
    qualifiers: Number(r.qualifiers),
    nearMisses: Number(r.nearMisses),
    unranked: Number(r.unranked),
    noReading: Number(r.noReading),
  }));
}

/** One stored day's output (the latest when no date is given). */
export async function getOptionScreenRun(
  research: Db,
  screen: string,
  scanDate?: string,
): Promise<{ scanDate: string; madeAt: Date; output: IvRvScreenOutput } | undefined> {
  const [row] = await research
    .select()
    .from(optionScreenRuns)
    .where(
      scanDate
        ? and(eq(optionScreenRuns.screen, screen), eq(optionScreenRuns.scanDate, scanDate))
        : eq(optionScreenRuns.screen, screen),
    )
    .orderBy(desc(optionScreenRuns.scanDate))
    .limit(1);
  return row
    ? { scanDate: row.scanDate, madeAt: row.madeAt, output: row.output as IvRvScreenOutput }
    : undefined;
}
