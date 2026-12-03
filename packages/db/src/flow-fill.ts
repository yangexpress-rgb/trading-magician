import type { InstrumentRef } from '@tm/backtest';
import {
  abnormalVolume,
  addDays,
  nyDate,
  type Bar,
  type BarRequest,
  type BarSeries,
  type HistoricalDataProvider,
} from '@tm/domain';
import { sql } from 'drizzle-orm';
import type { Database } from './client';
import { ROWS_FACTOR } from './patterns';
import { factorCoverage, factorSnapshots } from './schema';

/**
 * The flow signals historical fill (brief v0.2 §5, N558, ADR 0152): adds the
 * two P0 factors, `close_location` and `abnormal_volume`, to factor snapshot
 * rows stored before they joined the catalogue. A one-time exception to the
 * store's insert-only rule for these two keys only:
 *
 * - only a row that lacks the key gains it; every value already stored, of
 *   any factor, wins (`new || values`, guarded by `not (values ? key)`);
 * - coverage counts grow by the rows that gained each key, in the same
 *   transaction, as the snapshot job and the market-level fill keep them;
 * - each filled value is point in time as of its row's date: close_location
 *   from that row's own stored bar ratios, abnormal_volume from that day's
 *   volume and the 50 stored days before it, nothing after.
 *
 * close_location needs no bars: with p the previous adjusted close,
 * close_ret = c/p − 1, high_rel = h/p − 1 and low_rel = l/p − 1, so
 * (close_ret − low_rel) ÷ (high_rel − low_rel) = (c − l) ÷ (h − l). The two
 * agree to floating-point rounding (about 1e-15). A row without ratios (the
 * first day of an instrument's bars) or with high = low stays unknown.
 *
 * abnormal_volume needs volumes, which the store doesn't keep, so its part
 * fetches each instrument's daily bars again through the same provider, with
 * the same adjustment (split and dividend) and session (regular) as the
 * snapshot job, from 120 calendar days before its first stored row.
 */

export const FLOW_FILL_FACTORS = ['close_location', 'abnormal_volume'] as const;

/** Calendar days of bars fetched before an instrument's first stored row: 50 trading days and room. */
export const FLOW_FILL_WARMUP_DAYS = 120;

const barDate = (b: Bar) => nyDate(new Date(Date.parse(b.end) - 1));

async function addCoverage(
  tx: Parameters<Parameters<Database['transaction']>[0]>[0],
  factor: string,
  byDate: ReadonlyMap<string, number>,
): Promise<void> {
  const values = [...byDate]
    .filter(([, n]) => n > 0)
    .map(([asOf, known]) => ({ factor, asOf, known }));
  for (let i = 0; i < values.length; i += 1000)
    await tx
      .insert(factorCoverage)
      .values(values.slice(i, i + 1000))
      .onConflictDoUpdate({
        target: [factorCoverage.factor, factorCoverage.asOf],
        set: { known: sql`${factorCoverage.known} + excluded.known` },
      });
}

/** The stored snapshot dates, oldest first (from the coverage counts, so no table scan). */
export async function snapshotDates(db: Database): Promise<string[]> {
  const rows = await db
    .select({ asOf: factorCoverage.asOf })
    .from(factorCoverage)
    .where(sql`${factorCoverage.factor} = ${ROWS_FACTOR}`)
    .orderBy(factorCoverage.asOf);
  return rows.map((r) => r.asOf);
}

export interface CloseLocationFillResult {
  dates: number;
  rows: number;
  /** The last date done; the next pass starts after it. Null: nothing done. */
  through: string | null;
  /** Dates still to do after this pass. */
  pending: number;
}

/**
 * close_location from the stored ratios, date by date after `after`, at most
 * `maxDates` dates in one call.
 */
export async function fillCloseLocationFromRatios(
  db: Database,
  options: { after?: string | null; maxDates?: number } = {},
): Promise<CloseLocationFillResult> {
  const all = await snapshotDates(db);
  const todo = options.after ? all.filter((d) => d > (options.after as string)) : all;
  const batch = todo.slice(0, options.maxDates ?? 100);
  let rows = 0;
  for (const date of batch) {
    rows += await db.transaction(async (tx) => {
      const updated = await tx.execute<{ as_of: string }>(sql`
        update ${factorSnapshots}
        set "values" = jsonb_build_object(
            'close_location',
            (${factorSnapshots.closeRet} - ${factorSnapshots.lowRel})
              / (${factorSnapshots.highRel} - ${factorSnapshots.lowRel})
          ) || ${factorSnapshots.values}
        where ${factorSnapshots.asOf} = ${date}
          and not (${factorSnapshots.values} ? 'close_location')
          and ${factorSnapshots.closeRet} is not null
          and ${factorSnapshots.highRel} > ${factorSnapshots.lowRel}
        returning ${factorSnapshots.asOf}`);
      const n = updated.length;
      await addCoverage(tx, 'close_location', new Map([[date, n]]));
      return n;
    });
  }
  return {
    dates: batch.length,
    rows,
    through: batch.at(-1) ?? options.after ?? null,
    pending: todo.length - batch.length,
  };
}

export interface AbnormalVolumeFillOptions {
  db: Database;
  history: HistoricalDataProvider;
  refs: (ids: readonly string[]) => Promise<ReadonlyMap<string, InstrumentRef>>;
  /** Instruments are done in id order; the next pass starts after this one. */
  after?: string | null;
  /** Instruments whose bars come down together. */
  batchSize?: number;
  maxBatches?: number;
}

export interface AbnormalVolumeFillResult {
  instruments: number;
  rows: number;
  /** Rows of the batch that stayed unknown (under 50 prior volumes, no bar that day, zero median). */
  unknown: number;
  through: string | null;
  pending: number;
  warnings: string[];
}

/** The instruments with snapshot rows, with their first and last row, in id order. */
export async function snapshotInstruments(
  db: Database,
): Promise<{ id: string; first: string; last: string }[]> {
  const rows = await db
    .select({
      id: factorSnapshots.instrumentId,
      first: sql<string>`min(${factorSnapshots.asOf})::text`,
      last: sql<string>`max(${factorSnapshots.asOf})::text`,
    })
    .from(factorSnapshots)
    .groupBy(factorSnapshots.instrumentId)
    .orderBy(factorSnapshots.instrumentId);
  return rows;
}

/**
 * abnormal_volume from bars fetched again: per instrument, every stored row
 * without the key gets volume(T) ÷ the median of the 50 prior stored
 * volumes, the same `abnormalVolume` the snapshot job runs.
 */
export async function fillAbnormalVolume(
  options: AbnormalVolumeFillOptions,
): Promise<AbnormalVolumeFillResult> {
  const { db } = options;
  const all = await snapshotInstruments(db);
  const todo = options.after ? all.filter((r) => r.id > (options.after as string)) : all;
  const size = options.batchSize ?? 10;
  const maxBatches = options.maxBatches ?? 1;
  const result: AbnormalVolumeFillResult = {
    instruments: 0,
    rows: 0,
    unknown: 0,
    through: options.after ?? null,
    pending: todo.length,
    warnings: [],
  };
  for (let b = 0; b < maxBatches; b++) {
    const batch = todo.slice(b * size, (b + 1) * size);
    if (batch.length === 0) break;
    const refs = await options.refs(batch.map((r) => r.id));
    const requests: BarRequest[] = [];
    const asked: typeof batch = [];
    for (const r of batch) {
      const ref = refs.get(r.id);
      if (!ref) {
        result.warnings.push(`${r.id}: no instrument`);
        continue;
      }
      asked.push(r);
      requests.push({
        instrumentId: r.id,
        symbol: ref.symbol,
        assetClass: ref.assetClass,
        interval: '1d',
        from: addDays(r.first, -FLOW_FILL_WARMUP_DAYS),
        to: r.last,
        adjustment: 'split_and_dividend',
        session: 'regular',
      });
    }
    const answers: (BarSeries | Error)[] = options.history.getBarsMany
      ? await options.history.getBarsMany(requests)
      : await Promise.all(
          requests.map((q) =>
            options.history
              .getBars(q)
              .catch((e: unknown) => (e instanceof Error ? e : new Error(String(e)))),
          ),
        );
    for (let k = 0; k < asked.length; k++) {
      const inst = asked[k] as (typeof batch)[number];
      const answer = answers[k];
      if (!answer || answer instanceof Error) {
        result.warnings.push(
          `${requests[k]?.symbol}: ${answer?.message.slice(0, 160) ?? 'no answer'}`,
        );
        continue;
      }
      const filled = await fillOne(db, inst.id, answer.bars);
      result.rows += filled.rows;
      result.unknown += filled.unknown;
    }
    result.instruments += batch.length;
    result.pending -= batch.length;
    result.through = batch.at(-1)?.id ?? result.through;
  }
  if (result.warnings.length > 20) result.warnings.length = 20;
  return result;
}

/** One instrument's missing abnormal_volume values from its bars. */
export async function fillOne(
  db: Database,
  instrumentId: string,
  bars: readonly Bar[],
): Promise<{ rows: number; unknown: number }> {
  const at = new Map<string, number>();
  const volume: number[] = [];
  for (const b of bars) {
    at.set(barDate(b), volume.length);
    volume.push(b.volume.toNumber());
  }
  return db.transaction(async (tx) => {
    const missing = await tx.execute<{ as_of: string }>(sql`
      select ${factorSnapshots.asOf}::text as as_of from ${factorSnapshots}
      where ${factorSnapshots.instrumentId} = ${instrumentId}
        and not (${factorSnapshots.values} ? 'abnormal_volume')`);
    const pairs: [string, number][] = [];
    let unknown = 0;
    for (const { as_of } of missing) {
      const i = at.get(as_of);
      const v = i === undefined ? undefined : abnormalVolume(volume, i);
      if (v === undefined || !Number.isFinite(v)) unknown++;
      else pairs.push([as_of, v]);
    }
    const byDate = new Map<string, number>();
    for (let i = 0; i < pairs.length; i += 1000) {
      const chunk = pairs.slice(i, i + 1000);
      const json = JSON.stringify(chunk.map(([d, v]) => ({ d, v })));
      const updated = await tx.execute<{ as_of: string }>(sql`
        update ${factorSnapshots} f
        set "values" = jsonb_build_object('abnormal_volume', x.v) || f."values"
        from jsonb_to_recordset(${json}::jsonb) as x(d date, v jsonb)
        where f.instrument_id = ${instrumentId}
          and f.as_of = x.d
          and not (f."values" ? 'abnormal_volume')
        returning f.as_of::text as as_of`);
      for (const r of updated) byDate.set(r.as_of, (byDate.get(r.as_of) ?? 0) + 1);
    }
    await addCoverage(tx, 'abnormal_volume', byDate);
    return { rows: [...byDate.values()].reduce((a, b) => a + b, 0), unknown };
  });
}
