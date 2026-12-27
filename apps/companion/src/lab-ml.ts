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
  sameFeature,
  tolerancesText,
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
  // Which version of the row this is: 1 as first worked out, one more each time a corrected bar
  // replaced it (N856). Every reader reads lab.ml_feature, so the newest; the rows before are
  // kept beside it and never changed.
  `ALTER TABLE lab.ml_feature ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1`,
  `CREATE TABLE IF NOT EXISTS lab.ml_feature_prior (
     version text NOT NULL,
     instrument_id uuid NOT NULL,
     day date NOT NULL,
     revision integer NOT NULL,
     v double precision[] NOT NULL,
     reason text NOT NULL,
     replaced_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (version, instrument_id, day, replaced_at)
   )`,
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
  // Labels a corrected bar replaced (N896), as they were; lab.ml_label holds the newest.
  `CREATE TABLE IF NOT EXISTS lab.ml_label_prior (
     version text NOT NULL,
     instrument_id uuid NOT NULL,
     day date NOT NULL,
     y_fwd_ret_5 double precision,
     y_fwd_ret_10 double precision,
     y_hit_up3_dn3_10 double precision,
     label_end_5 date NOT NULL,
     label_end_10 date NOT NULL,
     reason text NOT NULL,
     replaced_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (version, instrument_id, day, replaced_at)
   )`,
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
 * Replaces stored rows whose values changed, keeping each row it replaces (N856). Rows equal to
 * what is stored stay as they are. One transaction per call, given by the caller.
 */
async function replaceMlRows(
  tx: postgres.Sql,
  id: string,
  rows: readonly { day: string; v: string }[],
  reason: string,
): Promise<number> {
  let replaced = 0;
  for (let i = 0; i < rows.length; i += 1_000) {
    const part = rows.slice(i, i + 1_000);
    const days = part.map((r) => r.day);
    const values = part.map((r) => r.v);
    await tx`
      insert into lab.ml_feature_prior (version, instrument_id, day, revision, v, reason)
      select f.version, f.instrument_id, f.day, f.revision, f.v, ${reason}
        from lab.ml_feature f
        join (select day, v::double precision[] as v
                from unnest(${days}::text[]::date[], ${values}::text[]) as t(day, v)) n
          on n.day = f.day
       where f.version = ${ML_FEATURE_VERSION} and f.instrument_id = ${id}::uuid
         and f.v is distinct from n.v`;
    const done = await tx`
      update lab.ml_feature f set v = n.v, revision = f.revision + 1
        from (select day, v::double precision[] as v
                from unnest(${days}::text[]::date[], ${values}::text[]) as t(day, v)) n
       where f.version = ${ML_FEATURE_VERSION} and f.instrument_id = ${id}::uuid
         and f.day = n.day and f.v is distinct from n.v`;
    replaced += done.count;
  }
  return replaced;
}

/** Drops a stock's rows from a day on that have no bar, keeping them in `lab.ml_feature_prior`. */
async function dropMlRows(tx: postgres.Sql, id: string, from: string): Promise<void> {
  await tx`
    with gone as (
      delete from lab.ml_feature f
       where f.version = ${ML_FEATURE_VERSION} and f.instrument_id = ${id}::uuid and f.day >= ${from}::date
         and not exists (select 1 from lab.bar b where b.instrument_id = f.instrument_id
                            and b.bar_size = '1d' and b.day = f.day)
      returning f.*)
    insert into lab.ml_feature_prior (version, instrument_id, day, revision, v, reason)
    select version, instrument_id, day, revision, v, ${ML_REASON_BARS} from gone`;
}

/**
 * A stock's stored labels whose window (the day itself to its tenth session after) holds one of
 * `days`, whose bars were corrected: worked out again, the ones before kept in
 * `lab.ml_label_prior` (N896). Other labels stay as they are. Days past the last stored label are
 * left to `computeMlLabelRows`, which waits for settled bars.
 */
export async function relabelMl(
  tx: postgres.Sql,
  id: string,
  days: ReadonlySet<string>,
  load: (sql: postgres.Sql, id: string) => Promise<LabBarSeries>,
): Promise<number> {
  const stored = await tx<
    {
      day: string;
      f5: number | null;
      f10: number | null;
      hit: number | null;
      e5: string;
      e10: string;
    }[]
  >`
    select day::text, y_fwd_ret_5 as f5, y_fwd_ret_10 as f10, y_hit_up3_dn3_10 as hit,
           label_end_5::text as e5, label_end_10::text as e10
      from lab.ml_label where version = ${ML_FEATURE_VERSION} and instrument_id = ${id}::uuid order by day`;
  const last = stored.at(-1)?.day;
  if (!last) return 0;
  const held = new Map(stored.map((r) => [r.day, r]));
  const sorted = [...days].sort();
  const touched = (from: string, to: string) => sorted.some((d) => d >= from && d <= to);
  const orNull = (x: number) => (Number.isNaN(x) ? null : x);
  const series = await load(tx, id);
  const rows = computeMlLabels(series)
    .filter((r) => r.day <= last && touched(r.day, r.end10))
    .map((r) => ({
      day: r.day,
      f5: orNull(r.fwd5),
      f10: orNull(r.fwd10),
      hit: orNull(r.hit),
      e5: r.end5,
      e10: r.end10,
    }))
    .filter((r) => {
      const h = held.get(r.day);
      return (
        !h ||
        h.f5 !== r.f5 ||
        h.f10 !== r.f10 ||
        h.hit !== r.hit ||
        h.e5 !== r.e5 ||
        h.e10 !== r.e10
      );
    });
  const have = new Set(series.days);
  const gone = stored.filter((r) => !have.has(r.day)).map((r) => r.day);
  const out = [...rows.filter((r) => held.has(r.day)).map((r) => r.day), ...gone];
  if (out.length)
    await tx`
      with old as (
        delete from lab.ml_label where version = ${ML_FEATURE_VERSION} and instrument_id = ${id}::uuid
           and day = any(${out}::text[]::date[]) returning *)
      insert into lab.ml_label_prior (version, instrument_id, day, y_fwd_ret_5, y_fwd_ret_10,
        y_hit_up3_dn3_10, label_end_5, label_end_10, reason)
      select version, instrument_id, day, y_fwd_ret_5, y_fwd_ret_10, y_hit_up3_dn3_10, label_end_5,
             label_end_10, ${ML_REASON_BARS} from old`;
  await insertMlLabels(tx, id, rows);
  return out.length;
}

async function insertMlLabels(
  sql: postgres.Sql,
  id: string,
  rows: readonly {
    day: string;
    f5: number | null;
    f10: number | null;
    hit: number | null;
    e5: string;
    e10: string;
  }[],
): Promise<void> {
  for (let i = 0; i < rows.length; i += 1_000) {
    const part = rows.slice(i, i + 1_000);
    await sql`
      insert into lab.ml_label (version, instrument_id, day, y_fwd_ret_5, y_fwd_ret_10,
        y_hit_up3_dn3_10, label_end_5, label_end_10)
      select ${ML_FEATURE_VERSION}, ${id}::uuid, day, f5, f10, hit, e5, e10 from unnest(
        ${part.map((r) => r.day)}::text[]::date[], ${part.map((r) => r.f5)}::float8[],
        ${part.map((r) => r.f10)}::float8[], ${part.map((r) => r.hit)}::float8[],
        ${part.map((r) => r.e5)}::text[]::date[], ${part.map((r) => r.e10)}::text[]::date[]
      ) as t(day, f5, f10, hit, e5, e10)
      on conflict do nothing`;
  }
}

export const ML_REASON_BARS = 'bars corrected by a later read';
export const ML_REASON_VOLUME = 'volume of days first read before it was final';

/**
 * `ml_v1` rows for instruments whose bars are ahead of their stored features.
 * New bars append; a history worked out again (new basis) was dropped by the
 * bar loader and comes back whole. Rows resting on a bar corrected since are
 * replaced, the ones before kept (N856).
 */
export async function computeMlFeatures(
  sql: postgres.Sql,
  load: (id: string) => Promise<LabBarSeries>,
  bar: string,
  limit: number,
): Promise<{ rows: number; replaced: number; pending: number }> {
  const behind = await sql<{ id: string; after: string | null; from: string | null }[]>`
    select s.instrument_id::text as id, f.last::text as after, s.ml_from::text as "from"
      from lab.bar_state s
      join lab.ml_instrument m on m.instrument_id = s.instrument_id
      left join lateral (
        select max(day) as last from lab.ml_feature
         where version = ${ML_FEATURE_VERSION} and instrument_id = s.instrument_id
      ) f on true
     where s.bar_size = ${bar} and s.last_day is not null
       and (s.ml_from is not null or f.last is null or f.last < s.last_day)
     order by s.instrument_id`;
  if (behind.length === 0) return { rows: 0, replaced: 0, pending: 0 };
  const [spyRow] = await sql<{ id: string }[]>`
    select instrument_id::text as id from lab.ml_instrument where symbol = 'SPY' and role = 'context'`;
  const spySeries = spyRow ? await load(spyRow.id) : undefined;
  const spy = spySeries ? { days: spySeries.days, close: spySeries.close } : undefined;
  let rows = 0;
  let replaced = 0;
  for (const { id, after, from } of behind.slice(0, limit)) {
    const series = id === spyRow?.id && spySeries ? spySeries : await load(id);
    const cols = computeMlV1(series, spy);
    const out: { day: string; v: string }[] = [];
    const again: { day: string; v: string }[] = [];
    series.days.forEach((day, i) => {
      const fresh = !after || day > after;
      if (!fresh && !(from && day >= from)) return;
      (fresh ? out : again).push({ day, v: doubles(cols.map((c) => c[i] as number)) });
    });
    // One transaction: a reader sees all the old rows or all the new ones.
    await sql.begin(async (tx) => {
      if (from) {
        replaced += await replaceMlRows(tx as unknown as postgres.Sql, id, again, ML_REASON_BARS);
        // Rows of days without a bar any more go, kept like the replaced ones (N896).
        await dropMlRows(tx as unknown as postgres.Sql, id, from);
        await tx`
          update lab.bar_state set ml_from = null
           where instrument_id = ${id}::uuid and bar_size = ${bar}`;
      }
      // Among the days worked out again there can be some the store had no row for (N896).
      const add = [...again, ...out];
      for (let i = 0; i < add.length; i += 1_000) {
        const part = add.slice(i, i + 1_000);
        await tx`
          insert into lab.ml_feature (version, instrument_id, day, v)
          select ${ML_FEATURE_VERSION}, ${id}::uuid, day, v::double precision[] from unnest(
            ${part.map((r) => r.day)}::text[]::date[], ${part.map((r) => r.v)}::text[]
          ) as t(day, v)
          on conflict do nothing`;
      }
    });
    rows += out.length;
  }
  return { rows, replaced, pending: Math.max(0, behind.length - limit) };
}

/** The columns that read volume; the others read prices only. */
export const ML_VOLUME_COLUMNS = [
  'liq_rel_vol_20',
  'liq_dollar_vol_20',
  'liq_updown_vol_20',
  'liq_amihud_20',
] as const;
/** The first day the daily job worked out by itself: days before came from a whole build. */
export const ML_FIRST_DAILY_DAY = '2026-12-17';
/** Relative, as the no look-ahead check's (lab.ts). */
const ML_VOLUME_TOLERANCE = 1e-5;

export interface MlVolumeDay {
  day: string;
  rows: number;
  /** Rows whose volume values differ from what the bars held now give. */
  differ: number;
  /** N884: of those, rows with a value beyond T3's feature tolerance (0.1%, or 1e-6 near zero). */
  beyond?: number;
}

/**
 * The one-time correction of the days first read before their volume was final (N856; owner,
 * 2026-12-25): the four volume columns only, from the bars held now. Every other value stays as it
 * was, and the row before is kept. Without `write` it only compares.
 */
export async function correctMlVolumes(
  sql: postgres.Sql,
  load: (id: string) => Promise<LabBarSeries>,
  options: { from?: string; write: boolean; onStock?: (done: number, of: number) => void },
): Promise<{ stocks: number; replaced: number; days: MlVolumeDay[] }> {
  const from = options.from ?? ML_FIRST_DAILY_DAY;
  const at = ML_VOLUME_COLUMNS.map((k) => ML_V1_COLUMNS.findIndex((c) => c.key === k));
  const stocks = await sql<{ id: string }[]>`
    select distinct instrument_id::text as id from lab.ml_feature
     where version = ${ML_FEATURE_VERSION} and day >= ${from}::date order by 1`;
  const days = new Map<string, MlVolumeDay>();
  let touched = 0;
  let replaced = 0;
  for (const [n, { id }] of stocks.entries()) {
    const stored = await sql<{ day: string; v: (number | null)[] }[]>`
      select day::text, v from lab.ml_feature
       where version = ${ML_FEATURE_VERSION} and instrument_id = ${id}::uuid and day >= ${from}::date
       order by day`;
    const series = await load(id);
    const cols = computeMlV1(series);
    const index = new Map(series.days.map((day, i) => [day, i]));
    const rows: { day: string; v: string }[] = [];
    for (const row of stored) {
      const d = days.get(row.day) ?? { day: row.day, rows: 0, differ: 0, beyond: 0 };
      days.set(row.day, d);
      d.rows++;
      const i = index.get(row.day);
      if (i === undefined) continue;
      const v = row.v.map((x) => x ?? NaN);
      const now = at.map((c) => (cols[c] as Float64Array)[i] as number);
      if (at.every((c, k) => sameValue(v[c] as number, now[k] as number))) continue;
      d.differ++;
      if (!at.every((c, k) => sameFeature(v[c] as number, now[k] as number)))
        d.beyond = (d.beyond ?? 0) + 1;
      at.forEach((c, k) => (v[c] = now[k] as number));
      rows.push({ day: row.day, v: doubles(v) });
    }
    if (rows.length) touched++;
    if (rows.length && options.write)
      replaced += await sql.begin((tx) =>
        replaceMlRows(tx as unknown as postgres.Sql, id, rows, ML_REASON_VOLUME),
      );
    options.onStock?.(n + 1, stocks.length);
  }
  return {
    stocks: touched,
    replaced,
    days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)),
  };
}

function sameValue(a: number, b: number): boolean {
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.isNaN(a) && Number.isNaN(b);
  return Math.abs(a - b) <= ML_VOLUME_TOLERANCE * Math.max(Math.abs(a), Math.abs(b));
}

/** Whether this store keeps replaced rows: a companion with N856 has run on it. */
export async function keepsPriorMlRows(sql: postgres.Sql): Promise<boolean> {
  const [row] = await sql<{ there: boolean }[]>`
    select to_regclass('lab.ml_feature_prior') is not null as there`;
  return !!row?.there;
}

export function mlVolumeLines(
  r: { stocks: number; replaced: number; days: readonly MlVolumeDay[] },
  write: boolean,
): string[] {
  const n = (x: number) => x.toLocaleString('en-US');
  const differ = r.days.reduce((a, d) => a + d.differ, 0);
  const beyond = r.days.reduce((a, d) => a + (d.beyond ?? d.differ), 0);
  return [
    // N884: the check, as a gate, passes on T3's feature tolerance; exact says whether all were equal.
    `${beyond === 0 ? 'PASSES' : 'STOPS'} on T3: ${n(beyond)} rows with a value beyond tolerance, ${n(differ - beyond)} within; exact: ${differ === 0 ? 'yes' : 'no'}. ${tolerancesText('t3')}`,
    `${n(r.days.reduce((a, d) => a + d.rows, 0))} stored ml_v1 rows compared with their bars, volume columns only.`,
    differ === 0
      ? 'All equal.'
      : `${n(differ)} rows of ${n(r.stocks)} instruments differ${write ? `; ${n(r.replaced)} replaced, the rows before are kept in lab.ml_feature_prior` : ''}.`,
    ...r.days.map((d) => `  ${d.day}: ${n(d.differ)} of ${n(d.rows)} rows`),
  ];
}

/**
 * Label rows for stocks whose bars reach past their stored labels (spec §9). `newest` names the
 * last closed session and the one before it: until a stock's bar of that session was read with the
 * day's final figures (`lab.bar_state.settled_for`, N857), its labels end a session earlier.
 */
export async function computeMlLabelRows(
  sql: postgres.Sql,
  load: (id: string) => Promise<LabBarSeries>,
  bar: string,
  limit: number,
  newest?: { day: string; before: string },
): Promise<{ rows: number; pending: number }> {
  // A stock is behind when its bars reach more than ten sessions past its last label.
  const reach = newest
    ? sql`case when s.last_day = ${newest.day}::date and s.settled_for is distinct from s.last_day
               then ${newest.before}::date else s.last_day end`
    : sql`s.last_day`;
  const behind = await sql<{ id: string; after: string | null; reach: string }[]>`
    select s.instrument_id::text as id, l.last::text as after, (${reach})::text as reach
      from lab.bar_state s
      join lab.ml_instrument m on m.instrument_id = s.instrument_id and m.role = 'stock'
      left join lateral (
        select max(day) as last, max(label_end_10) as end10 from lab.ml_label
         where version = ${ML_FEATURE_VERSION} and instrument_id = s.instrument_id
      ) l on true
     where s.bar_size = ${bar} and s.last_day is not null
       and (l.end10 is null or l.end10 < ${reach})
       and s.first_day is not null and s.last_day - s.first_day > 20
     order by s.instrument_id`;
  let rows = 0;
  const orNull = (x: number) => (Number.isNaN(x) ? null : x);
  for (const { id, after, reach: to } of behind.slice(0, limit)) {
    const series = await load(id);
    const labels = computeMlLabels(series).filter(
      (r) => (!after || r.day > after) && r.end10 <= to,
    );
    await insertMlLabels(
      sql,
      id,
      labels.map((r) => ({
        day: r.day,
        f5: orNull(r.fwd5),
        f10: orNull(r.fwd10),
        hit: orNull(r.hit),
        e5: r.end5,
        e10: r.end10,
      })),
    );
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
  view: 'membership' | 'pattern_membership' = 'membership',
): Promise<string> {
  const [row] = await sql<{ sig: string }[]>`
    select md5(coalesce(string_agg(group_id || ':' || instrument_id::text || ':' || from_date::text
             || ':' || coalesce(to_date::text, ''), ',' order by group_id, instrument_id, from_date), ''))
           as sig
      from lab.${sql(view)} where group_id in ${sql([...groups])} and instrument_id is not null`;
  return row?.sig ?? '';
}

/**
 * Builds the Parquet files once every instrument's features have caught up and
 * SPY's features reach a day the last good build did not, or the membership
 * changed or a stored row was replaced since it (spec §10–§11).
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
  // Rows replaced since the last build (N856) are written to the files too.
  const [revised] = await sql<{ since: boolean }[]>`
    select coalesce(max(replaced_at) > (select ran_at from lab.ml_export where id = 1), false) as since
      from lab.ml_feature_prior where version = ${ML_FEATURE_VERSION}`;
  if (
    done?.ok &&
    done.through &&
    done.through >= reach.last &&
    done.members === members &&
    !revised?.since
  )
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
