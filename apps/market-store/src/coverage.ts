import { addDays, isTradingDay, nyClock, nyDate, tradingDays } from '@tm/domain';
import type { CoverageSummary } from './cloud';
import { closeBatch, currentStoreVersion, openBatch, schemaVersion, type Sql } from './db';
import { must } from './util';

/**
 * Coverage per instrument (ADR 0223): first and last day held, the trading
 * days missing between them (as ranges), and misses (a symbol in scope that
 * the vendor sent no bars for). Derived from vendor rows, so tagged and
 * deleted with them.
 */

export interface CoverageRow {
  firstDay: string | null;
  lastDay: string | null;
  rows: number;
  expected: number;
  gaps: [string, string][];
  missReason: string | null;
}

/** Coverage of one series from its sorted days (pure). */
export function coverageOf(
  days: readonly string[],
  wanted: { from: string; to: string },
): CoverageRow {
  const held = days.filter((d) => d >= wanted.from && d <= wanted.to);
  if (held.length === 0) {
    return {
      firstDay: null,
      lastDay: null,
      rows: 0,
      expected: tradingDays(wanted.from, wanted.to).length,
      gaps: [],
      missReason: 'no bars from the vendor for this symbol in scope',
    };
  }
  const first = must(held[0]);
  const last = must(held.at(-1));
  const expectedDays = tradingDays(first, last);
  const have = new Set(held);
  const gaps: [string, string][] = [];
  let open: string | null = null;
  let prev: string | null = null;
  for (const d of expectedDays) {
    if (!have.has(d)) {
      open ??= d;
      prev = d;
    } else if (open) {
      gaps.push([open, prev ?? open]);
      open = null;
    }
  }
  if (open) gaps.push([open, prev ?? open]);
  return {
    firstDay: first,
    lastDay: last,
    rows: held.length,
    expected: expectedDays.length,
    gaps,
    missReason: null,
  };
}

/** The last trading day on or before `day`. */
export function lastTradingDayOnOrBefore(day: string): string {
  let d = day;
  for (let i = 0; i < 15 && !isTradingDay(d); i++) {
    d = new Date(Date.parse(`${d}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  }
  return d;
}

/** New York wall clock as HH:MM, midnight as 00:00 (some ICU builds say 24:00). */
export function nyHHMM(now: Date): string {
  const c = nyClock(now).padStart(5, '0');
  return c.startsWith('24') ? `00${c.slice(2)}` : c;
}

/**
 * The newest day whose daily bar is final: today once the evening has
 * started (20:00 New York), else the session before.
 */
export function lastFinalDay(now: Date): string {
  const today = nyDate(now);
  const day = nyHHMM(now) >= '20:00' ? today : addDays(today, -1);
  return lastTradingDayOnOrBefore(day);
}

/**
 * Each instrument's coverage row, which also says its daily history was read to the end: bars
 * without a row are not served (N834). So a run that read only some instruments names them.
 */
export async function refreshCoverage(
  sql: Sql,
  input: {
    version: number;
    vendor: string;
    feed: string;
    scopeFrom: string;
    through: string;
    instrumentIds?: number[];
  },
): Promise<{ instruments: number; misses: number; withGaps: number }> {
  const batch = await openBatch(sql, {
    version: input.version,
    vendor: input.vendor,
    feed: input.feed,
    endpoint: 'derive:coverage',
    request: { scopeFrom: input.scopeFrom, through: input.through },
  });
  const instruments = await sql<{ id: string; symbol: string }[]>`
    SELECT instrument_id AS id, symbol FROM store.instrument
     WHERE ${input.instrumentIds ? sql`instrument_id IN ${sql(input.instrumentIds)}` : sql`in_scope`}
        OR ticker_of IN (SELECT h.instrument_id FROM store.instrument h
                          WHERE ${input.instrumentIds ? sql`h.instrument_id IN ${sql(input.instrumentIds)}` : sql`h.in_scope`})
     ORDER BY instrument_id`;
  let misses = 0;
  let withGaps = 0;
  for (const i of instruments) {
    const days = (
      await sql<{ day: string }[]>`
        SELECT day::text AS day FROM store.bar_1d_raw WHERE instrument_id = ${i.id} ORDER BY day`
    ).map((r) => r.day);
    const c = coverageOf(days, { from: input.scopeFrom, to: input.through });
    if (c.missReason) misses += 1;
    if (c.gaps.length) withGaps += 1;
    await sql`
      INSERT INTO store.coverage
        (instrument_id, series, symbol, wanted_from, wanted_to, first_day, last_day, rows, expected,
         gaps, miss_reason, store_version, vendor, feed, fetched_at, batch_id)
      VALUES (${i.id}, 'bar_1d', ${i.symbol}, ${input.scopeFrom}, ${input.through}, ${c.firstDay},
              ${c.lastDay}, ${c.rows}, ${c.expected}, ${sql.json(c.gaps as never)}, ${c.missReason},
              ${input.version}, ${batch.vendor}, ${batch.feed}, ${batch.fetchedAt}, ${batch.batchId})
      ON CONFLICT (instrument_id, series) DO UPDATE SET
        symbol = excluded.symbol, wanted_from = excluded.wanted_from, wanted_to = excluded.wanted_to,
        first_day = excluded.first_day, last_day = excluded.last_day, rows = excluded.rows,
        expected = excluded.expected, gaps = excluded.gaps, miss_reason = excluded.miss_reason,
        store_version = excluded.store_version, checked_at = now(), fetched_at = excluded.fetched_at,
        batch_id = excluded.batch_id, vendor = excluded.vendor, feed = excluded.feed`;
  }
  await closeBatch(sql, batch, { status: 'done', requests: 0, rows: instruments.length });
  return { instruments: instruments.length, misses, withGaps };
}

/** The summary for the app's coverage page (CoverageSink). */
export async function coverageSummary(sql: Sql, now = new Date()): Promise<CoverageSummary> {
  const version = await currentStoreVersion(sql);
  const [agg] = await sql<
    {
      instruments: string;
      with_bars: string;
      with_gaps: string;
      rows: string | null;
      first_day: string | null;
      last_day: string | null;
    }[]
  >`SELECT count(*) AS instruments,
           count(*) FILTER (WHERE rows > 0) AS with_bars,
           count(*) FILTER (WHERE jsonb_array_length(gaps) > 0) AS with_gaps,
           sum(rows) AS rows, min(first_day)::text AS first_day, max(last_day)::text AS last_day
      FROM store.coverage WHERE series = 'bar_1d'`;
  const misses = await sql<{ symbol: string; reason: string }[]>`
    SELECT symbol, miss_reason AS reason FROM store.coverage
    WHERE series = 'bar_1d' AND miss_reason IS NOT NULL ORDER BY symbol`;
  const [re] = await sql<{ n: string }[]>`
    SELECT count(*) AS n FROM store.readjustment
    WHERE from_set IS NOT NULL AND at > now() - interval '7 days'`;
  return {
    storeVersion: version?.version ?? null,
    dataThrough: version?.dataThrough ?? null,
    schemaVersion: await schemaVersion(sql),
    instruments: Number(agg?.instruments ?? 0),
    withBars: Number(agg?.with_bars ?? 0),
    misses,
    withGaps: Number(agg?.with_gaps ?? 0),
    rows: Number(agg?.rows ?? 0),
    firstDay: agg?.first_day ?? null,
    lastDay: agg?.last_day ?? null,
    readjustmentsLast7Days: Number(re?.n ?? 0),
    checkedAt: now.toISOString(),
  };
}

/**
 * Coverage of an intraday series (N818) per instrument in scope, from the
 * per-day ledger (`store.intraday_day`), never the billion-row bar tables:
 * days with bars, the trading days missing between the first and the last,
 * and misses (no intraday bars at all since `scopeFrom`).
 */
export async function refreshIntradayCoverage(
  sql: Sql,
  input: {
    version: number;
    vendor: string;
    feed: string;
    series: 'bar_1m' | 'bar_5m';
    scopeFrom: string;
    through: string;
  },
): Promise<{ instruments: number; misses: number; withGaps: number }> {
  const batch = await openBatch(sql, {
    version: input.version,
    vendor: input.vendor,
    feed: input.feed,
    endpoint: `derive:coverage:${input.series}`,
    request: { scopeFrom: input.scopeFrom, through: input.through },
  });
  // Only instruments whose series was asked for at all; a series never backfilled has no rows.
  const instruments = await sql<{ id: string; symbol: string }[]>`
    SELECT i.instrument_id AS id, i.symbol FROM store.instrument i
     WHERE (i.in_scope OR EXISTS (SELECT 1 FROM store.instrument h
                                   WHERE h.instrument_id = i.ticker_of AND h.in_scope))
       AND EXISTS (SELECT 1 FROM store.intraday_progress p
                                  WHERE p.series = ${input.series} AND p.instrument_id = i.instrument_id)
     ORDER BY i.instrument_id`;
  let misses = 0;
  let withGaps = 0;
  for (const i of instruments) {
    const days = (
      await sql<{ day: string; rows: number }[]>`
        SELECT day::text AS day, rows FROM store.intraday_day
         WHERE series = ${input.series} AND instrument_id = ${i.id} ORDER BY day`
    ).map((r) => r.day);
    const c = coverageOf(days, { from: input.scopeFrom, to: input.through });
    const [sum] = await sql<{ n: string | null }[]>`
      SELECT sum(rows) AS n FROM store.intraday_day
       WHERE series = ${input.series} AND instrument_id = ${i.id}
         AND day BETWEEN ${input.scopeFrom} AND ${input.through}`;
    if (c.missReason) misses += 1;
    if (c.gaps.length) withGaps += 1;
    await sql`
      INSERT INTO store.coverage
        (instrument_id, series, symbol, wanted_from, wanted_to, first_day, last_day, rows, expected,
         gaps, miss_reason, store_version, vendor, feed, fetched_at, batch_id)
      VALUES (${i.id}, ${input.series}, ${i.symbol}, ${input.scopeFrom}, ${input.through},
              ${c.firstDay}, ${c.lastDay}, ${Number(sum?.n ?? 0)}, ${c.expected},
              ${sql.json(c.gaps as never)}, ${c.missReason}, ${input.version}, ${batch.vendor},
              ${batch.feed}, ${batch.fetchedAt}, ${batch.batchId})
      ON CONFLICT (instrument_id, series) DO UPDATE SET
        symbol = excluded.symbol, wanted_from = excluded.wanted_from, wanted_to = excluded.wanted_to,
        first_day = excluded.first_day, last_day = excluded.last_day, rows = excluded.rows,
        expected = excluded.expected, gaps = excluded.gaps, miss_reason = excluded.miss_reason,
        store_version = excluded.store_version, checked_at = now(), fetched_at = excluded.fetched_at,
        batch_id = excluded.batch_id, vendor = excluded.vendor, feed = excluded.feed`;
  }
  await closeBatch(sql, batch, { status: 'done', requests: 0, rows: instruments.length });
  return { instruments: instruments.length, misses, withGaps };
}
