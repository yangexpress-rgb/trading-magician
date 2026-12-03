import { asc, eq, sql } from 'drizzle-orm';
import type { Database, Transaction } from './client';
import { optionVolumeDaily } from './schema';

/**
 * Daily options volume per underlying (N555, ADR 0151). Global public data in
 * the Core Store: the worker sums each trading day's own stored chain snapshot
 * (Research Store) into one row per underlying, and replaces the whole day
 * when the day is captured again. Capture only: nothing reads it yet.
 */

type Db = Database | Transaction;

export type StockVolumeSource = 'alpaca_sip' | 'alpaca_iex';

/** One underlying's sums over a day's stored snapshot, straight from the rows. */
export interface SnapshotVolume {
  underlyingId: string;
  callVolume: number;
  putVolume: number;
  contractCount: number;
  contractsWithoutVolume: number;
  /** The feeds the day's rows carry; a day's snapshot comes from one feed. */
  feeds: string[];
  chainAsOf: Date;
  chainFetchedAt: Date;
}

/** Sums each underlying's stored snapshot for `date`, calls and puts apart (nulls count as 0). */
export async function sumSnapshotVolumes(research: Db, date: string): Promise<SnapshotVolume[]> {
  const rows = await research.execute<{
    underlying_id: string;
    call_volume: string;
    put_volume: string;
    contracts: number;
    without_volume: number;
    feeds: string[];
    chain_as_of: string;
    fetched_at: string;
  }>(sql`
    select s.underlying_id,
           coalesce(sum(s.volume) filter (where c.right = 'call'), 0)::text as call_volume,
           coalesce(sum(s.volume) filter (where c.right = 'put'), 0)::text as put_volume,
           count(*)::int as contracts,
           count(*) filter (where s.volume is null)::int as without_volume,
           array_agg(distinct s.feed) as feeds,
           max(s.file_timestamp)::text as chain_as_of,
           max(s.fetched_at)::text as fetched_at
      from option_chain_snapshot s
      join option_contract c on c.id = s.contract_id
     where s.as_of_date = ${date}::date
     group by s.underlying_id`);
  return [...rows].map((r) => ({
    underlyingId: r.underlying_id,
    callVolume: Number(r.call_volume),
    putVolume: Number(r.put_volume),
    contractCount: r.contracts,
    contractsWithoutVolume: r.without_volume,
    feeds: r.feeds,
    chainAsOf: new Date(r.chain_as_of),
    chainFetchedAt: new Date(r.fetched_at),
  }));
}

/**
 * The days since `sinceDate` whose snapshots are not captured yet: a day with
 * no rows, or one whose snapshot was stored again (or an underlying added by
 * a retry) after its rows were written.
 */
export async function volumeDaysDue(research: Db, core: Db, sinceDate: string) {
  const snaps = await research.execute<{ date: string; fetched_at: string; underlyings: number }>(
    sql`
    select s.as_of_date::text as date, max(s.fetched_at)::text as fetched_at,
           count(distinct s.underlying_id)::int as underlyings
      from option_chain_snapshot s
     where s.as_of_date >= ${sinceDate}::date
     group by s.as_of_date
     order by 1`,
  );
  const captured = await core.execute<{ date: string; recorded_at: string; n: number }>(sql`
    select v.date::text as date, min(v.recorded_at)::text as recorded_at, count(*)::int as n
      from option_volume_daily v
     where v.date >= ${sinceDate}::date
     group by v.date`);
  const byDate = new Map([...captured].map((c) => [c.date, c]));
  return [...snaps]
    .filter((s) => {
      const c = byDate.get(s.date);
      if (!c) return true;
      return c.n < s.underlyings || Date.parse(s.fetched_at) > Date.parse(c.recorded_at);
    })
    .map((s) => s.date);
}

export interface OptionVolumeRow {
  underlyingId: string;
  callVolume: number;
  putVolume: number;
  contractCount: number;
  contractsWithoutVolume: number;
  stockVolume: number | null;
  stockVolumeSource: StockVolumeSource | null;
  source: string;
  chainAsOf: Date;
  chainFetchedAt: Date;
}

/** Replaces every row of `date` with `rows`, in one transaction. */
export async function replaceOptionVolumeDay(
  db: Database,
  date: string,
  rows: readonly OptionVolumeRow[],
  recordedAt: Date,
) {
  await db.transaction(async (tx) => {
    await tx.delete(optionVolumeDaily).where(eq(optionVolumeDaily.date, date));
    for (let i = 0; i < rows.length; i += 500) {
      await tx.insert(optionVolumeDaily).values(
        rows.slice(i, i + 500).map((r) => ({
          underlyingId: r.underlyingId,
          date,
          callVolume: r.callVolume,
          putVolume: r.putVolume,
          totalVolume: r.callVolume + r.putVolume,
          contractCount: r.contractCount,
          contractsWithoutVolume: r.contractsWithoutVolume,
          stockVolume: r.stockVolume,
          stockVolumeSource: r.stockVolumeSource,
          source: r.source,
          chainAsOf: r.chainAsOf,
          chainFetchedAt: r.chainFetchedAt,
          recordedAt,
        })),
      );
    }
  });
}

/** A day's stored rows, for checks and tests. */
export async function loadOptionVolumeDay(db: Db, date: string) {
  return db
    .select()
    .from(optionVolumeDaily)
    .where(eq(optionVolumeDaily.date, date))
    .orderBy(asc(optionVolumeDaily.underlyingId));
}
