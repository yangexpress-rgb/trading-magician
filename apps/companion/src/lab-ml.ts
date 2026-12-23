import {
  computeMlLabels,
  computeMlV1,
  GICS_2018_FROM,
  GICS_2023_FROM,
  ML_FEATURE_VERSION,
  ML_V1_COLUMNS,
  ML_ROW_DROP_ALERT_PCT,
  mlRowDrop,
  mlSectorOn,
  type LabBarSeries,
  type LabCheckResult,
  type LabMlStore,
} from '@tm/domain';
import type postgres from 'postgres';

/**
 * The ML feature store's per-stock features on the ML host (spec
 * docs/ml/ml_features_spec_v1.md §1–§4, ADR 0210): `ml_v1` for every
 * instrument in the lake (members, former members, sector ETFs, SPY, QQQ,
 * VIX), kept in `lab.ml_feature` at full precision. The Parquet job
 * (`python -m lab.features`) reads them with `lab.ml_column` (the stored
 * order), `lab.ml_instrument` (symbol, role, sectors) and `lab.membership`.
 */

export const LAB_ML_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS lab.ml_feature (
     version text NOT NULL,
     instrument_id uuid NOT NULL,
     day date NOT NULL,
     v double precision[] NOT NULL,
     PRIMARY KEY (version, instrument_id, day)
   )`,
  `CREATE INDEX IF NOT EXISTS lab_ml_feature_day_idx ON lab.ml_feature (version, day)`,
  `CREATE TABLE IF NOT EXISTS lab.ml_column (
     version text NOT NULL,
     idx integer NOT NULL,
     key text NOT NULL,
     family text NOT NULL,
     app jsonb,
     plain text NOT NULL,
     PRIMARY KEY (version, idx)
   )`,
  // One row per instrument the store reads: its symbol, whether it is a stock or
  // context (sector ETF or market symbol), and its GICS sector in today's scheme and
  // before the 2023 and 2018 changes (ml-sectors.ts, approximate).
  // Labels (spec §9): entry at the open of t+1; a row once bar t+10 exists, never changed.
  // A label is null where its window crosses a gap of more than 20 sessions in the bars.
  `CREATE TABLE IF NOT EXISTS lab.ml_label (
     version text NOT NULL,
     instrument_id uuid NOT NULL,
     day date NOT NULL,
     y_fwd_ret_5 double precision,
     y_fwd_ret_10 double precision,
     y_hit_up3_dn3_10 double precision,
     label_end_5 date NOT NULL,
     label_end_10 date NOT NULL,
     PRIMARY KEY (version, instrument_id, day)
   )`,
  // Stores made before the gap rule: both returns were required.
  `DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'lab.ml_label'::regclass
                 AND attname IN ('y_fwd_ret_5', 'y_fwd_ret_10') AND attnotnull) THEN
       ALTER TABLE lab.ml_label ALTER COLUMN y_fwd_ret_5 DROP NOT NULL,
         ALTER COLUMN y_fwd_ret_10 DROP NOT NULL;
     END IF;
   END $$`,
  `CREATE INDEX IF NOT EXISTS lab_ml_label_day_idx ON lab.ml_label (version, day)`,
  // The last Parquet build (python -m lab.features): through which day, and its status line.
  `CREATE TABLE IF NOT EXISTS lab.ml_export (
     id integer PRIMARY KEY DEFAULT 1,
     through date,
     ok boolean NOT NULL,
     summary jsonb,
     error text,
     ran_at timestamptz NOT NULL DEFAULT now()
   )`,
  // Who was a member on which days when the files were built: a change (a new
  // import, a hand-kept change, a re-judged listing) builds the files again.
  `ALTER TABLE lab.ml_export ADD COLUMN IF NOT EXISTS members text`,
  `CREATE TABLE IF NOT EXISTS lab.ml_instrument (
     instrument_id uuid PRIMARY KEY,
     symbol text NOT NULL,
     role text NOT NULL,
     sector text,
     sector_before_2023 text,
     sector_before_2018 text
   )`,
];

/** A day inside each sector era, for `mlSectorOn`. */
const BEFORE_2018 = '2018-01-02';
const BEFORE_2023 = '2020-01-02';
const NOW = '2026-01-02';
if (!(
  BEFORE_2018 < GICS_2018_FROM &&
  BEFORE_2023 >= GICS_2018_FROM &&
  BEFORE_2023 < GICS_2023_FROM
))
  throw new Error('sector era days out of order');

/** A Postgres array literal of doubles, NULL for unknown. */
const doubles = (v: readonly number[]) =>
  `{${v.map((x) => (Number.isFinite(x) ? String(x) : 'NULL')).join(',')}}`;

export async function ensureMlColumns(sql: postgres.Sql): Promise<void> {
  const [have] = await sql<{ n: number }[]>`
    select count(*)::int as n from lab.ml_column where version = ${ML_FEATURE_VERSION}`;
  if ((have?.n ?? 0) === ML_V1_COLUMNS.length) return;
  await sql.begin(async (tx) => {
    await tx`delete from lab.ml_column where version = ${ML_FEATURE_VERSION}`;
    for (const [idx, c] of ML_V1_COLUMNS.entries())
      await tx`
        insert into lab.ml_column (version, idx, key, family, app, plain)
        values (${ML_FEATURE_VERSION}, ${idx}, ${c.key}, ${c.family},
          ${c.app ? JSON.stringify(c.app) : null}::text::jsonb, ${c.plain})`;
  });
}

/** Symbols, roles and sectors of the instruments the store reads (refreshed each pass). */
export async function refreshMlInstruments(
  sql: postgres.Sql,
  groups: readonly string[],
  marketSymbols: readonly string[],
): Promise<number> {
  const members = await sql<{ id: string; symbols: string[]; now: string | null }[]>`
    select p.instrument_id::text as id,
           array_agg(p.symbol order by p.from_date desc) as symbols,
           max(i.symbol) as now
      from lab.membership p left join companion.instrument i on i.id = p.instrument_id
     where p.group_id = any(${groups}::text[]) and p.instrument_id is not null
     group by p.instrument_id`;
  const context = await sql<{ id: string; symbol: string }[]>`
    select instrument_id::text as id, symbol from lab.context_symbol
    union
    select distinct on (symbol) id::text, symbol from companion.instrument
     where symbol = any(${[...marketSymbols]}::text[]) and asset_class in ('stock', 'etf', 'index')`;
  const rows: {
    instrument_id: string;
    symbol: string;
    role: string;
    sector: string | null;
    sector_before_2023: string | null;
    sector_before_2018: string | null;
  }[] = [];
  const seen = new Set<string>();
  for (const c of context) {
    seen.add(c.id);
    rows.push({
      instrument_id: c.id,
      symbol: c.symbol,
      role: 'context',
      sector: null,
      sector_before_2023: null,
      sector_before_2018: null,
    });
  }
  for (const m of members) {
    if (seen.has(m.id)) continue;
    const names = [...new Set([m.now, ...m.symbols].filter((s): s is string => !!s))];
    const on = (day: string) => {
      for (const s of names) {
        const sector = mlSectorOn(s, day);
        if (sector) return sector;
      }
      return null;
    };
    rows.push({
      instrument_id: m.id,
      symbol: names[0] ?? '?',
      role: 'stock',
      sector: on(NOW),
      sector_before_2023: on(BEFORE_2023),
      sector_before_2018: on(BEFORE_2018),
    });
  }
  await sql.begin(async (tx) => {
    await tx`delete from lab.ml_instrument`;
    for (let i = 0; i < rows.length; i += 1_000)
      await tx`insert into lab.ml_instrument ${tx(rows.slice(i, i + 1_000))}`;
  });
  return rows.length;
}

/**
 * `ml_v1` rows for instruments whose bars are ahead of their stored features.
 * New bars append; a history worked out again (new basis) was dropped by the
 * bar loader and comes back whole.
 */
export async function computeMlFeatures(
  sql: postgres.Sql,
  load: (id: string) => Promise<LabBarSeries>,
  bar: string,
  limit: number,
): Promise<{ rows: number; pending: number }> {
  const behind = await sql<{ id: string; after: string | null }[]>`
    select s.instrument_id::text as id, f.last::text as after
      from lab.bar_state s
      join lab.ml_instrument m on m.instrument_id = s.instrument_id
      left join lateral (
        select max(day) as last from lab.ml_feature
         where version = ${ML_FEATURE_VERSION} and instrument_id = s.instrument_id
      ) f on true
     where s.bar_size = ${bar} and s.last_day is not null and (f.last is null or f.last < s.last_day)
     order by s.instrument_id`;
  if (behind.length === 0) return { rows: 0, pending: 0 };
  const [spyRow] = await sql<{ id: string }[]>`
    select instrument_id::text as id from lab.ml_instrument where symbol = 'SPY' and role = 'context'`;
  const spySeries = spyRow ? await load(spyRow.id) : undefined;
  const spy = spySeries ? { days: spySeries.days, close: spySeries.close } : undefined;
  let rows = 0;
  for (const { id, after } of behind.slice(0, limit)) {
    const series = id === spyRow?.id && spySeries ? spySeries : await load(id);
    const cols = computeMlV1(series, spy);
    const out: { day: string; v: string }[] = [];
    series.days.forEach((day, i) => {
      if (after && day <= after) return;
      out.push({ day, v: doubles(cols.map((c) => c[i] as number)) });
    });
    for (let i = 0; i < out.length; i += 1_000) {
      const part = out.slice(i, i + 1_000);
      await sql`
        insert into lab.ml_feature (version, instrument_id, day, v)
        select ${ML_FEATURE_VERSION}, ${id}::uuid, day, v::double precision[] from unnest(
          ${part.map((r) => r.day)}::text[]::date[], ${part.map((r) => r.v)}::text[]
        ) as t(day, v)
        on conflict do nothing`;
    }
    rows += out.length;
  }
  return { rows, pending: Math.max(0, behind.length - limit) };
}

/** Label rows for stocks whose bars reach past their stored labels (spec §9). */
export async function computeMlLabelRows(
  sql: postgres.Sql,
  load: (id: string) => Promise<LabBarSeries>,
  bar: string,
  limit: number,
): Promise<{ rows: number; pending: number }> {
  // A stock is behind when its bars reach more than ten sessions past its last label.
  const behind = await sql<{ id: string; after: string | null }[]>`
    select s.instrument_id::text as id, l.last::text as after
      from lab.bar_state s
      join lab.ml_instrument m on m.instrument_id = s.instrument_id and m.role = 'stock'
      left join lateral (
        select max(day) as last, max(label_end_10) as end10 from lab.ml_label
         where version = ${ML_FEATURE_VERSION} and instrument_id = s.instrument_id
      ) l on true
     where s.bar_size = ${bar} and s.last_day is not null
       and (l.end10 is null or l.end10 < s.last_day)
       and s.first_day is not null and s.last_day - s.first_day > 20
     order by s.instrument_id`;
  let rows = 0;
  const orNull = (x: number) => (Number.isNaN(x) ? null : x);
  for (const { id, after } of behind.slice(0, limit)) {
    const series = await load(id);
    const labels = computeMlLabels(series).filter((r) => !after || r.day > after);
    for (let i = 0; i < labels.length; i += 1_000) {
      const part = labels.slice(i, i + 1_000);
      await sql`
        insert into lab.ml_label (version, instrument_id, day, y_fwd_ret_5, y_fwd_ret_10,
          y_hit_up3_dn3_10, label_end_5, label_end_10)
        select ${ML_FEATURE_VERSION}, ${id}::uuid, day, f5, f10, hit, e5, e10 from unnest(
          ${part.map((r) => r.day)}::text[]::date[], ${part.map((r) => orNull(r.fwd5))}::float8[],
          ${part.map((r) => orNull(r.fwd10))}::float8[],
          ${part.map((r) => orNull(r.hit))}::float8[],
          ${part.map((r) => r.end5)}::text[]::date[], ${part.map((r) => r.end10)}::text[]::date[]
        ) as t(day, f5, f10, hit, e5, e10)
        on conflict do nothing`;
    }
    rows += labels.length;
  }
  return { rows, pending: Math.max(0, behind.length - limit) };
}

/** Runs `python -m lab.features --out <folder>` on the host; resolves with its exit code and last lines. */
export type MlExport = () => Promise<{ code: number; tail: string[] }>;

export interface MlExportSummary {
  version: string;
  written: number[];
  last_day: string | null;
  rows_by_day: Record<string, number>;
  seconds: number;
  nan?: Record<string, number | null>;
  labels_through?: string | null;
  carried_days?: string[];
  rank_failures?: string[];
}

/** The last Parquet build as the status push carries it (spec §11 status row; N762). */
export async function mlStoreStatus(sql: postgres.Sql): Promise<LabMlStore | null> {
  const [row] = await sql<
    {
      through: string | null;
      ok: boolean;
      summary: MlExportSummary | null;
      error: string | null;
      ran_at: Date;
    }[]
  >`select through::text, ok, summary, error, ran_at from lab.ml_export where id = 1`;
  if (!row) return null;
  // A failed build keeps the last good summary beside its error.
  // The shared client may hand back jsonb as text and timestamps as strings.
  const summary =
    typeof row.summary === 'string' ? (JSON.parse(row.summary) as MlExportSummary) : row.summary;
  const s = row.ok ? summary : null;
  const rows = mlRowDrop(s?.rows_by_day ?? {});
  const nan = Object.entries(s?.nan ?? {})
    .filter((e): e is [string, number] => typeof e[1] === 'number')
    .map(([column, share]) => ({
      column: column.slice(0, 60),
      share: Math.min(1, Math.max(0, share)),
    }))
    .sort((a, b) => b.share - a.share || a.column.localeCompare(b.column))
    .slice(0, 200);
  return {
    version: ML_FEATURE_VERSION,
    ok: row.ok,
    ranAt: new Date(row.ran_at).toISOString(),
    through: row.through,
    seconds: s?.seconds ?? null,
    error: row.error ? row.error.slice(-400) : null,
    rowsLastDay: rows.last,
    rowsDayBefore: rows.before,
    rowDropPct: rows.dropPct,
    labelsThrough: s?.labels_through ?? null,
    carriedDays: (s?.carried_days ?? []).slice(-10),
    rankFailures: (s?.rank_failures ?? []).slice(0, 20).map((r) => r.slice(0, 80)),
    nan,
  };
}

/** The check the status carries for the feature store: built, no row drop over 5%, ranks sane. */
export function mlStoreCheck(store: LabMlStore | null): LabCheckResult {
  const base = { id: 'ml_store', label: 'ML feature store build' };
  if (!store) return { ...base, passed: true, detail: 'No feature store build yet.', checked: 0 };
  if (!store.ok)
    return {
      ...base,
      passed: false,
      detail: `The last build failed: ${store.error ?? 'no message'}`.slice(0, 400),
      checked: 0,
    };
  const problems: string[] = [];
  if (store.rowDropPct !== null && store.rowDropPct > ML_ROW_DROP_ALERT_PCT)
    problems.push(
      `${store.rowsLastDay} rows on ${store.through}, ${store.rowDropPct}% fewer than the ${store.rowsDayBefore} the day before (alert above ${ML_ROW_DROP_ALERT_PCT}%)`,
    );
  if (store.rankFailures.length)
    problems.push(`rank columns off: ${store.rankFailures.slice(0, 5).join(', ')}`);
  return {
    ...base,
    passed: problems.length === 0,
    detail: (problems.length
      ? problems.join('; ')
      : `${store.rowsLastDay ?? 0} rows on ${store.through ?? 'no day'}${store.rowDropPct !== null ? ` (${store.rowDropPct <= 0 ? 'no drop' : `${store.rowDropPct}% fewer than the day before`})` : ''}, every rank column in [0, 1] with a median near 0.5.`
    ).slice(0, 400),
    checked: store.rowsLastDay ?? 0,
  };
}

/** The universes the feature files cover. */
const ML_GROUPS = ['sp500', 'ndx'] as const;

/**
 * A fingerprint of who was a member of `groups` on which days (priced periods
 * only), so a membership change is noticed by everything built over it.
 */
export async function membershipSignature(
  sql: postgres.Sql,
  groups: readonly string[],
): Promise<string> {
  const [row] = await sql<{ sig: string }[]>`
    select md5(coalesce(string_agg(group_id || ':' || instrument_id::text || ':' || from_date::text
             || ':' || coalesce(to_date::text, ''), ',' order by group_id, instrument_id, from_date), ''))
           as sig
      from lab.membership where group_id in ${sql([...groups])} and instrument_id is not null`;
  return row?.sig ?? '';
}

/**
 * Builds the Parquet files once every instrument's features have caught up and
 * SPY's features reach a day the last good build did not, or the membership
 * changed since it (spec §10–§11).
 */
export async function exportMlParquet(
  sql: postgres.Sql,
  run: MlExport,
  log?: (line: string) => void,
): Promise<MlExportSummary | null> {
  const [reach] = await sql<{ last: string | null }[]>`
    select max(f.day)::text as last from lab.ml_feature f
      join lab.ml_instrument i on i.instrument_id = f.instrument_id and i.symbol = 'SPY'
     where f.version = ${ML_FEATURE_VERSION}`;
  if (!reach?.last) return null;
  const members = await membershipSignature(sql, ML_GROUPS);
  const [done] = await sql<
    { through: string | null; ok: boolean; ran_at: Date | string; members: string | null }[]
  >`select through::text, ok, ran_at, members from lab.ml_export where id = 1`;
  if (done?.ok && done.through && done.through >= reach.last && done.members === members)
    return null;
  // A failed build is tried again an hour later, not every pass.
  if (done && !done.ok && Date.now() - new Date(done.ran_at).getTime() < 3_600_000) return null;
  const result = await run();
  const last = result.tail.at(-1) ?? '';
  let summary: MlExportSummary | null = null;
  if (result.code === 0) {
    try {
      summary = JSON.parse(last) as MlExportSummary;
    } catch {
      summary = null;
    }
  }
  await sql`
    insert into lab.ml_export (id, through, ok, summary, error, ran_at, members)
    values (1, ${summary?.last_day ?? null}, ${summary !== null},
      ${summary ? JSON.stringify(summary) : null}::text::jsonb,
      ${summary ? null : result.tail.slice(-5).join('\n').slice(0, 2_000)}, now(),
      ${summary ? members : (done?.members ?? null)})
    on conflict (id) do update set through = coalesce(excluded.through, lab.ml_export.through),
      ok = excluded.ok, summary = coalesce(excluded.summary, lab.ml_export.summary),
      error = excluded.error, ran_at = excluded.ran_at, members = excluded.members`;
  log?.(
    summary
      ? `lab ml_v1 Parquet: through ${summary.last_day}, years written ${summary.written.join(', ') || 'none'}, ${summary.seconds} s`
      : `lab ml_v1 Parquet failed: ${last}`,
  );
  return summary;
}
