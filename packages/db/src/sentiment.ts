import {
  FNG_SERIES,
  type FngComponent,
  type FngComponentKey,
  type FngDay,
  type FngReading,
  type StoredFngDay,
} from '@tm/domain';
import { and, asc, desc, eq, gte, lte, sql } from 'drizzle-orm';
import type { Database, Transaction } from './client';
import { sentimentDays, sentimentPayloads, sentimentReadings } from './schema';

/**
 * The stored sentiment series (Fear & Greed brief v0.2, N474, ADR 0140).
 * Days are inserted once and never rewritten; the latest reading and the raw
 * payloads of the last good and failed fetch are replaced in place.
 */

type Db = Database | Transaction;

/** One day to store, with when it became known (`fngKnownAt`). */
export interface NewSentimentDay extends FngDay {
  knownAt: string;
  components?: Partial<Record<FngComponentKey, FngComponent>> | undefined;
}

export interface SaveSentimentResult {
  /** Days stored by this call. */
  inserted: string[];
  /** Days already stored whose fetched score differs: kept as stored, only reported. */
  disagreements: { date: string; stored: string; fetched: number }[];
}

/**
 * Stores the days not stored yet; a day already stored is never changed
 * (brief v0.2 §2: what a live strategy saw is what the record keeps). A
 * fetched score that differs from the stored one is returned for the log.
 */
export async function saveSentimentDays(
  db: Db,
  days: readonly NewSentimentDay[],
  options: { via: 'backfill' | 'poll'; fetchedAt: Date; series?: string },
): Promise<SaveSentimentResult> {
  const series = options.series ?? FNG_SERIES;
  const result: SaveSentimentResult = { inserted: [], disagreements: [] };
  if (days.length === 0) return result;
  const dates = days.map((d) => d.date).sort();
  const stored = new Map(
    (
      await db
        .select({ date: sentimentDays.date, score: sentimentDays.score })
        .from(sentimentDays)
        .where(
          and(
            eq(sentimentDays.series, series),
            gte(sentimentDays.date, dates[0] as string),
            lte(sentimentDays.date, dates.at(-1) as string),
          ),
        )
    ).map((r) => [r.date, r.score]),
  );
  const fresh: NewSentimentDay[] = [];
  for (const d of days) {
    const have = stored.get(d.date);
    if (have === undefined) fresh.push(d);
    else if (Number(have) !== d.score)
      result.disagreements.push({ date: d.date, stored: have, fetched: d.score });
  }
  for (let i = 0; i < fresh.length; i += 500) {
    const rows = await db
      .insert(sentimentDays)
      .values(
        fresh.slice(i, i + 500).map((d) => ({
          series,
          date: d.date,
          score: String(d.score),
          rating: d.rating,
          components: d.components ?? null,
          knownAt: new Date(d.knownAt),
          fetchedAt: options.fetchedAt,
          via: options.via,
        })),
      )
      // A concurrent writer got there first: its row stands.
      .onConflictDoNothing()
      .returning({ date: sentimentDays.date });
    result.inserted.push(...rows.map((r) => r.date));
  }
  result.inserted.sort();
  return result;
}

/** Stored days from `from` to `to` (inclusive), oldest first, as the bars read them. */
export async function loadSentimentDays(
  db: Db,
  from: string,
  to: string,
  series = FNG_SERIES,
): Promise<StoredFngDay[]> {
  const rows = await db
    .select({
      date: sentimentDays.date,
      score: sentimentDays.score,
      rating: sentimentDays.rating,
      knownAt: sentimentDays.knownAt,
    })
    .from(sentimentDays)
    .where(
      and(
        eq(sentimentDays.series, series),
        gte(sentimentDays.date, from),
        lte(sentimentDays.date, to),
      ),
    )
    .orderBy(asc(sentimentDays.date));
  return rows.map((r) => ({ ...r, knownAt: r.knownAt.toISOString() }));
}

export interface SentimentCoverage {
  days: number;
  first: string | null;
  last: string | null;
  /** The newest day with component scores (from polls only). */
  firstWithComponents: string | null;
}

export async function sentimentCoverage(db: Db, series = FNG_SERIES): Promise<SentimentCoverage> {
  const [row] = await db
    .select({
      days: sql<number>`count(*)::int`,
      first: sql<string | null>`min(${sentimentDays.date})::text`,
      last: sql<string | null>`max(${sentimentDays.date})::text`,
      firstWithComponents: sql<
        string | null
      >`min(${sentimentDays.date}) filter (where ${sentimentDays.components} is not null)::text`,
    })
    .from(sentimentDays)
    .where(eq(sentimentDays.series, series));
  return row ?? { days: 0, first: null, last: null, firstWithComponents: null };
}

/** The newest stored day with its components, for the tab's component list. */
export async function latestSentimentDay(
  db: Db,
  series = FNG_SERIES,
): Promise<
  { date: string; score: string; rating: string; components: unknown; knownAt: Date } | undefined
> {
  const [row] = await db
    .select({
      date: sentimentDays.date,
      score: sentimentDays.score,
      rating: sentimentDays.rating,
      components: sentimentDays.components,
      knownAt: sentimentDays.knownAt,
    })
    .from(sentimentDays)
    .where(eq(sentimentDays.series, series))
    .orderBy(desc(sentimentDays.date))
    .limit(1);
  return row;
}

export async function saveSentimentReading(
  db: Db,
  reading: FngReading,
  fetchedAt: Date,
  series = FNG_SERIES,
): Promise<void> {
  await db
    .insert(sentimentReadings)
    .values({ series, reading, fetchedAt })
    .onConflictDoUpdate({ target: sentimentReadings.series, set: { reading, fetchedAt } });
}

export async function loadSentimentReading(
  db: Db,
  series = FNG_SERIES,
): Promise<{ reading: FngReading; fetchedAt: Date } | undefined> {
  const [row] = await db
    .select({ reading: sentimentReadings.reading, fetchedAt: sentimentReadings.fetchedAt })
    .from(sentimentReadings)
    .where(eq(sentimentReadings.series, series));
  return row ? { reading: row.reading as FngReading, fetchedAt: row.fetchedAt } : undefined;
}

/** Bodies longer than this are cut (the five-year backfill is about 0.9 MB). */
const MAX_BODY = 1_200_000;

/** Keeps the raw answer of the last good or last failed fetch (brief v0.2 §2). */
export async function saveSentimentPayload(
  db: Db,
  kind: 'good' | 'failed',
  p: { fetchedAt: Date; status: number | null; error: string | null; body: string | null },
  series = FNG_SERIES,
): Promise<void> {
  const values = {
    fetchedAt: p.fetchedAt,
    status: p.status,
    error: p.error?.slice(0, 500) ?? null,
    body: p.body?.slice(0, MAX_BODY) ?? null,
  };
  await db
    .insert(sentimentPayloads)
    .values({ series, kind, ...values })
    .onConflictDoUpdate({
      target: [sentimentPayloads.series, sentimentPayloads.kind],
      set: values,
    });
}
