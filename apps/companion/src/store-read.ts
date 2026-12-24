import type postgres from 'postgres';

/**
 * Read-only looks at the local research store (N831; reviewer, 2026-12-24): the outlook's
 * snapshots and outcomes, the stored index closes and the row counts. They exist so that nobody
 * writes a throwaway script that signs in to the store. Every function here only selects, and the
 * command runs them on a connection the database itself holds to read-only transactions.
 */

export const STORE_READS = ['arrivals', 'snapshots', 'outcomes', 'series', 'counts'] as const;
export type StoreRead = (typeof STORE_READS)[number];

const NY = 'America/New_York';
const STAMP = 'YYYY-MM-DD HH24:MI:SS';

/** The days a read covers, both ends included. */
export interface DayRange {
  from: string;
  to: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** `--from` and `--to` as real days; two weeks to `today` when left out. */
export function dayRange(
  from: string | undefined,
  to: string | undefined,
  today: string,
): DayRange {
  const day = (name: string, value: string): string => {
    const ms = DAY.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
    if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value)
      throw new Error(`--${name} takes a day as YYYY-MM-DD`);
    return value;
  };
  const end = to === undefined ? undefined : day('to', to);
  const start =
    from === undefined
      ? new Date(Date.parse(`${end ?? today}T00:00:00Z`) - 14 * 86_400_000)
          .toISOString()
          .slice(0, 10)
      : day('from', from);
  // The pre-close and evening snapshots are for a later session than today's.
  const last = end ?? '9999-12-31';
  if (start > last) throw new Error('--from is after --to');
  return { from: start, to: last };
}

/** The first of `tables` this store does not have, so a read can say so rather than fail. */
export async function missingTable(
  sql: postgres.Sql,
  tables: readonly string[],
): Promise<string | undefined> {
  for (const table of tables) {
    const [row] = await sql<{ held: boolean }[]>`select to_regclass(${table}) is not null as held`;
    if (!row?.held) return table;
  }
  return undefined;
}

export interface SnapshotSummary {
  day: string;
  snapshot: string;
  frozenAt: string | null;
  receivedAt: string | null;
  version: string | null;
  codeVersion: string | null;
  lateMinutes: number | null;
  /** Why it was missed, when no snapshot was frozen. */
  missed: string | null;
  indexes: {
    index: string;
    vix: number | null;
    rebuiltClose: boolean;
    predictions: { label: string; source: string; pUp: number }[];
    /** Baselines left out for a missing input, with the reason. */
    fallbacks: { label: string; source: string; reason: string }[];
    /** Model inputs missing at the freeze, by label. */
    missingInputs: Record<string, string[]>;
  }[];
}

interface PushedIndex {
  index?: string;
  vix?: number | null;
  rebuiltClose?: boolean;
  predictions?: { label: string; source: string; pUp: number }[];
  fallbacks?: { label: string; source: string; reason: string }[];
  model?: { labels?: { label: string; missing?: { column: string }[] }[] } | null;
}

/** Each snapshot of the range, frozen or missed, with the numbers it sent. */
export async function snapshotSummaries(
  sql: postgres.Sql,
  range: DayRange,
): Promise<SnapshotSummary[]> {
  const rows = await sql<(Omit<SnapshotSummary, 'indexes'> & { indexes: PushedIndex[] | null })[]>`
    with keys as (
      select day, snapshot from lab.outlook_snapshot
      union select day, snapshot from lab.outlook_missed
    )
    select to_char(k.day, 'YYYY-MM-DD') as day, k.snapshot,
           to_char(s.frozen_at at time zone ${NY}, ${STAMP}) as "frozenAt",
           to_char(a.received_at at time zone ${NY}, ${STAMP}) as "receivedAt",
           s.version, s.code_version as "codeVersion",
           (s.run->>'lateMinutes')::int as "lateMinutes",
           case when s.day is null then
             (select m.reason from lab.outlook_missed m
               where m.day = k.day and m.snapshot = k.snapshot order by m.noted_at desc limit 1)
           end as missed,
           s.push->'indexes' as indexes
      from keys k
      left join lab.outlook_snapshot s on s.day = k.day and s.snapshot = k.snapshot
      left join lab.outlook_arrival a on a.day = k.day and a.snapshot = k.snapshot
     where k.day between ${range.from}::date and ${range.to}::date
     order by k.day, array_position(array['preclose', 'close', 'preopen'], k.snapshot)`;
  return rows.map((r) => ({
    ...r,
    indexes: (r.indexes ?? []).map((ix) => ({
      index: ix.index ?? '?',
      vix: ix.vix ?? null,
      rebuiltClose: ix.rebuiltClose ?? false,
      predictions: ix.predictions ?? [],
      fallbacks: ix.fallbacks ?? [],
      missingInputs: Object.fromEntries(
        (ix.model?.labels ?? [])
          .filter((l) => l.missing?.length)
          .map((l) => [l.label, (l.missing ?? []).map((m) => m.column)]),
      ),
    })),
  }));
}

export function snapshotLines(rows: readonly SnapshotSummary[]): string[] {
  const out: string[] = [];
  for (const r of rows) {
    out.push(
      r.frozenAt
        ? `${r.day}  ${r.snapshot.padEnd(8)}  frozen ${r.frozenAt}  received ${r.receivedAt ?? 'not noted'}  ${r.version ?? ''}  ${r.codeVersion ?? ''}${r.lateMinutes ? `  ${r.lateMinutes} min late` : ''}`
        : `${r.day}  ${r.snapshot.padEnd(8)}  missed: ${r.missed ?? 'no reason noted'}`,
    );
    for (const ix of r.indexes) {
      const numbers = ix.predictions
        .map((p) => `${p.label}/${p.source} ${p.pUp.toFixed(4)}`)
        .join(', ');
      out.push(
        `            ${ix.index}  VIX ${ix.vix ?? 'missing'}${ix.rebuiltClose ? '  rebuilt close' : ''}  ${numbers || 'no numbers'}`,
      );
      for (const f of ix.fallbacks)
        out.push(`            ${ix.index}  left out ${f.label}/${f.source}: ${f.reason}`);
      for (const [label, columns] of Object.entries(ix.missingInputs))
        out.push(
          `            ${ix.index}  model inputs missing for ${label}: ${columns.join(', ')}`,
        );
    }
  }
  return out;
}

export interface OutcomeSummary {
  day: string;
  index: string;
  rebuiltClose: boolean;
  cc: number;
  co: number | null;
  oc: number | null;
  recordedAt: string;
  codeVersion: string;
  /** Scored numbers of this outcome, and how many had the direction right (no direction: not counted). */
  scores: number;
  called: number;
  hits: number;
}

/** What each session of the range did, official and rebuilt close apart, with its score count. */
export async function outcomeSummaries(
  sql: postgres.Sql,
  range: DayRange,
): Promise<OutcomeSummary[]> {
  const rows = await sql<OutcomeSummary[]>`
    select to_char(o.day, 'YYYY-MM-DD') as day, o.index_id as index,
           o.rebuilt_close as "rebuiltClose", o.cc, o.co, o.oc,
           to_char(o.recorded_at at time zone ${NY}, ${STAMP}) as "recordedAt",
           o.code_version as "codeVersion",
           count(s.day)::int as scores, count(s.hit)::int as called,
           (count(*) filter (where s.hit))::int as hits
      from lab.outlook_outcome o
      left join lab.outlook_score s
        on s.day = o.day and s.index_id = o.index_id and s.rebuilt_close = o.rebuilt_close
     where o.day between ${range.from}::date and ${range.to}::date
     group by o.day, o.index_id, o.rebuilt_close
     order by o.day, o.index_id, o.rebuilt_close desc`;
  return rows.map((r) => ({ ...r }));
}

const percent = (x: number | null) => (x === null ? '-' : `${(x * 100).toFixed(3)}%`);

export function outcomeLines(rows: readonly OutcomeSummary[]): string[] {
  return rows.map(
    (r) =>
      `${r.day}  ${r.index}  ${r.rebuiltClose ? 'rebuilt ' : 'official'}  close to close ${percent(r.cc)}, to the open ${percent(r.co)}, open to close ${percent(r.oc)}  ${r.scores} scores, ${r.hits} of ${r.called} right  recorded ${r.recordedAt}`,
  );
}

export interface SeriesRow {
  day: string;
  series: string;
  value: number;
  source: string;
  firstSeen: string;
  changedAt: string | null;
}

/** The stored index closes of the range: where each value came from and when it was first held. */
export async function seriesRows(
  sql: postgres.Sql,
  range: DayRange,
  series?: readonly string[],
): Promise<SeriesRow[]> {
  const rows = await sql<SeriesRow[]>`
    select to_char(day, 'YYYY-MM-DD') as day, series, value, source,
           to_char(first_seen at time zone ${NY}, ${STAMP}) as "firstSeen",
           to_char(changed_at at time zone ${NY}, ${STAMP}) as "changedAt"
      from lab.index_series
     where day between ${range.from}::date and ${range.to}::date
       ${series?.length ? sql`and series = any(${[...series]})` : sql``}
     order by day, series`;
  return rows.map((r) => ({ ...r }));
}

export function seriesLines(rows: readonly SeriesRow[]): string[] {
  return rows.map(
    (r) =>
      `${r.day}  ${r.series.padEnd(9)}  ${String(r.value).padStart(10)}  ${r.source.padEnd(6)}  first seen ${r.firstSeen}  changed ${r.changedAt ?? '-'}`,
  );
}

export interface TableCount {
  table: string;
  rows: number;
  /** False: the database's own estimate, for a table too large to count quickly. */
  exact: boolean;
}

/** Tables up to this size on disk are counted; a larger one shows the database's estimate. */
export const COUNT_EXACT_BYTES = 256 * 1024 * 1024;

/** Every table of the store with its row count, in the schemas the app made. */
export async function tableCounts(
  sql: postgres.Sql,
  options: { schema?: string; exact?: boolean; exactBytes?: number } = {},
): Promise<TableCount[]> {
  const limit = options.exactBytes ?? COUNT_EXACT_BYTES;
  const tables = await sql<
    { schema: string; name: string; bytes: string; estimate: number; partitioned: boolean }[]
  >`
    select n.nspname as schema, c.relname as name, pg_table_size(c.oid)::text as bytes,
           c.reltuples::float8 as estimate, c.relkind = 'p' as partitioned
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and n.nspname not like 'pg\\_%' and n.nspname <> 'information_schema'
       ${options.schema ? sql`and n.nspname = ${options.schema}` : sql``}
     order by n.nspname, c.relname`;
  const out: TableCount[] = [];
  for (const t of tables) {
    const table = `${t.schema}.${t.name}`;
    // A negative estimate means the table was never analyzed: only a count says anything.
    if (options.exact || t.estimate < 0 || (!t.partitioned && Number(t.bytes) <= limit)) {
      const [row] = await sql<{ n: string }[]>`select count(*)::text as n from ${sql(table)}`;
      out.push({ table, rows: Number(row?.n ?? 0), exact: true });
    } else out.push({ table, rows: Math.round(t.estimate), exact: false });
  }
  return out;
}

export function countLines(rows: readonly TableCount[]): string[] {
  const width = Math.max(0, ...rows.map((r) => r.table.length));
  return rows.map(
    (r) =>
      `${r.table.padEnd(width)}  ${String(r.rows).padStart(12)}${r.exact ? '' : '  (estimate)'}`,
  );
}
