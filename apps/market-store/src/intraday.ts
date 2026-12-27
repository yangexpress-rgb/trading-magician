import { addDays, nyDate, NYSE_ZONE, zonedWallTimeToIso } from '@tm/domain';
import Decimal from 'decimal.js';
import type { StoredBar, VendorBar } from './adjust';
import { closeBatch, openBatch, type Batch, type Sql } from './db';
import { nextMonth, partitionName } from './migrations';
import { ownerOn, tickerOwners, withFormers } from './owners';
import type { ScopeInstrument } from './universe';
import { insertParts } from './util';
import type { IntradayTimeframe, IntradayVendor } from './vendor';

/**
 * Intraday stock bars (ADR 0223 P2, N818): 1-minute bars from 2016-01-04 for
 * scope (b), raw as Alpaca returns them (adjustment=raw, SIP), in a table
 * partitioned by month. 5-minute bars for back tests are built from them the
 * way Alpaca builds its own (clock-aligned 5-minute buckets of every minute
 * that traded, extended hours included), or served from stored Alpaca 5Min
 * bars when `compare-5m` shows the two differ (the setting `fiveMinuteSource`).
 *
 * The backfill is resumable and idempotent by symbol-month: each finished
 * (series, instrument, month) is a row in `store.intraday_progress` with the
 * last New York day asked for; a run asks again only for what is not done.
 */

export type IntradaySeries = 'bar_1m' | 'bar_5m';

export const SERIES: Record<
  IntradaySeries,
  { table: string; timeframe: IntradayTimeframe; minutes: number }
> = {
  bar_1m: { table: 'store.bar_1m_raw', timeframe: '1Min', minutes: 1 },
  bar_5m: { table: 'store.bar_5m_raw', timeframe: '5Min', minutes: 5 },
};

/** The first day of 1-minute bars in scope (b): Alpaca's own first day (2020-01-02 before N893). */
export const MINUTE_FROM = '2016-01-04';
/** Symbols per request and per unit of work (as the daily ingest asks). */
export const INTRADAY_SYMBOLS = 100;
const INSERT_ROWS = 2_000;

/** A stored intraday bar: start in epoch ms and the vendor's numbers as text. */
export interface IntradayRow {
  ts: number;
  /** The vendor's own `t` when it was not the canonical form, else null. */
  tText: string | null;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string;
  n: string | null;
  vw: string | null;
}

/** Alpaca's bar time text: second precision, `Z` (e.g. 2024-06-10T13:30:00Z). */
export const canonicalT = (ms: number) => new Date(ms).toISOString().replace(/\.000Z$/, 'Z');

const text = (n: number | undefined | null) =>
  n === undefined || n === null || !Number.isFinite(n) ? null : String(n);

/** A vendor bar as a stored row (pure). */
export function toIntradayRow(b: VendorBar): IntradayRow {
  const ts = Date.parse(b.t);
  return {
    ts,
    tText: canonicalT(ts) === b.t ? null : b.t,
    o: String(b.o),
    h: String(b.h),
    l: String(b.l),
    c: String(b.c),
    v: String(b.v),
    n: text(b.n),
    vw: text(b.vw),
  };
}

/** A stored row as the StoredBar the adjuster takes (its day is the New York date of its start). */
export function toStoredBar(r: IntradayRow): StoredBar {
  return {
    day: nyDate(new Date(r.ts)),
    t: r.tText ?? canonicalT(r.ts),
    o: r.o,
    h: r.h,
    l: r.l,
    c: r.c,
    v: r.v,
    n: r.n,
    vw: r.vw,
  };
}

/**
 * Bars of `minutes` built from 1-minute bars (pure), as Alpaca builds them:
 * buckets start on the clock (:00, :05, … in New York, which is a whole number
 * of hours from UTC), hold every minute that traded in [start, start + size),
 * extended hours included; open of the first minute, high and low over all,
 * close of the last, volume and trade count summed, VWAP volume-weighted over
 * the minutes' VWAPs. A bucket with missing minutes is built from those it
 * has; an empty bucket is no bar (Alpaca sends none). Half days need nothing
 * special: the buckets are the clock's, the session filter is the app's.
 *
 * Alpaca computes its 5-minute VWAP from trades, so the last digits of `vw`
 * may differ from this one; `compare-5m` measures it.
 */
export function aggregateBars(rows: readonly IntradayRow[], minutes = 5): IntradayRow[] {
  const size = minutes * 60_000;
  const out: IntradayRow[] = [];
  let i = 0;
  while (i < rows.length) {
    const first = rows[i] as IntradayRow;
    const start = Math.floor(first.ts / size) * size;
    let h = new Decimal(first.h);
    let l = new Decimal(first.l);
    let v = new Decimal(0);
    let n: Decimal | null = new Decimal(0);
    let pv: Decimal | null = new Decimal(0);
    let last = first;
    for (; i < rows.length; i++) {
      const r = rows[i] as IntradayRow;
      if (r.ts >= start + size) break;
      const rh = new Decimal(r.h);
      const rl = new Decimal(r.l);
      if (rh.gt(h)) h = rh;
      if (rl.lt(l)) l = rl;
      const rv = new Decimal(r.v);
      v = v.plus(rv);
      n = n === null || r.n === null ? null : n.plus(r.n);
      pv = pv === null || r.vw === null ? null : pv.plus(rv.times(r.vw));
      last = r;
    }
    out.push({
      ts: start,
      tText: null,
      o: first.o,
      h: h.toString(),
      l: l.toString(),
      c: last.c,
      v: v.toString(),
      n: n === null ? null : n.toString(),
      vw: pv === null || v.isZero() ? null : String(pv.div(v).toNumber()),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Months and days

/** `YYYY-MM` of a date. */
export const monthOf = (day: string) => day.slice(0, 7);

/** Every `YYYY-MM` from `from`'s month to `to`'s, inclusive. */
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let m = monthOf(from); m <= monthOf(to); m = nextMonth(m)) out.push(m);
  return out;
}

/** The last calendar day of a month. */
export const monthEnd = (month: string) => addDays(`${nextMonth(month)}-01`, -1);

/** The instant a New York calendar day starts. */
export function nyDayStart(day: string): string {
  const iso = zonedWallTimeToIso(`${day}T00:00`, NYSE_ZONE);
  if (!iso) throw new Error(`No New York midnight for ${day}`);
  return new Date(iso).toISOString();
}

/** The request window for New York days [from, to]: from's midnight to just before to+1's. */
export function dayWindow(from: string, to: string): { start: string; end: string } {
  const end = new Date(Date.parse(nyDayStart(addDays(to, 1))) - 1_000).toISOString();
  return { start: nyDayStart(from), end };
}

// ---------------------------------------------------------------------------
// Partitions

const madePartitions = new Set<string>();

/** Makes sure the monthly partitions of `table` for these UTC months exist. */
export async function ensurePartitions(
  sql: Sql,
  table: string,
  months: readonly string[],
): Promise<void> {
  const db = String(sql.options.database);
  const missing = months.filter((m) => !madePartitions.has(`${db}|${table}|${m}`));
  if (!missing.length) return;
  const base = table.replace(/^store\./, '');
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(822302)`;
    for (const m of missing) {
      await tx.unsafe(
        `CREATE TABLE IF NOT EXISTS store.${partitionName(base, m)} PARTITION OF ${table}
           FOR VALUES FROM ('${m}-01 00:00:00+00') TO ('${nextMonth(m)}-01 00:00:00+00')`,
      );
    }
  });
  for (const m of missing) madePartitions.add(`${db}|${table}|${m}`);
}

// ---------------------------------------------------------------------------
// Ingest

export interface IntradayCounts {
  requests: number;
  inserted: number;
  changed: number;
  units: number;
}

/** One unit of work: some instruments, one month, the New York days to ask for. */
export interface IntradayUnit {
  month: string;
  from: string;
  to: string;
  instruments: ScopeInstrument[];
}

async function writeRows(
  sql: Sql,
  table: string,
  batch: Batch,
  rows: { instrumentId: number; row: IntradayRow }[],
): Promise<{ inserted: number; changed: number }> {
  let inserted = 0;
  let changed = 0;
  for (const bars of insertParts(rows, INSERT_ROWS)) {
    const part = bars.map(({ instrumentId, row }) => ({
      instrument_id: instrumentId,
      ts: new Date(row.ts).toISOString(),
      t_text: row.tText,
      o: row.o,
      h: row.h,
      l: row.l,
      c: row.c,
      v: row.v,
      n: row.n,
      vw: row.vw,
      vendor: batch.vendor,
      feed: batch.feed,
      fetched_at: batch.fetchedAt,
      batch_id: batch.batchId,
    }));
    // Partitioned tables cannot return xmax: insert the new rows first, then rewrite only the
    // held rows whose numbers changed.
    const added = await sql<{ instrument_id: string; ts: Date }[]>`
      INSERT INTO ${sql(table)} ${sql(part)}
      ON CONFLICT (instrument_id, ts) DO NOTHING
      RETURNING instrument_id, ts`;
    inserted += added.length;
    if (added.length === part.length) continue;
    const isNew = new Set(added.map((a) => `${a.instrument_id}|${a.ts.toISOString()}`));
    const rest = part.filter((p) => !isNew.has(`${p.instrument_id}|${p.ts}`));
    for (const held of insertParts(rest, INSERT_ROWS)) {
      const r = await sql`
        INSERT INTO ${sql(table)} ${sql(held)}
        ON CONFLICT (instrument_id, ts) DO UPDATE SET
          t_text = excluded.t_text, o = excluded.o, h = excluded.h, l = excluded.l, c = excluded.c,
          v = excluded.v, n = excluded.n, vw = excluded.vw, vendor = excluded.vendor,
          feed = excluded.feed, fetched_at = excluded.fetched_at, batch_id = excluded.batch_id
        WHERE (${sql(table)}.t_text, ${sql(table)}.o, ${sql(table)}.h, ${sql(table)}.l,
               ${sql(table)}.c, ${sql(table)}.v, ${sql(table)}.n, ${sql(table)}.vw)
          IS DISTINCT FROM (excluded.t_text, excluded.o, excluded.h, excluded.l, excluded.c,
               excluded.v, excluded.n, excluded.vw)`;
      changed += r.count;
    }
  }
  return { inserted, changed };
}

/** Recomputes the per-day ledger of these instruments over New York days [from, to]. */
async function refreshDays(
  sql: Sql,
  series: IntradaySeries,
  ids: readonly number[],
  from: string,
  to: string,
  batch: Batch,
): Promise<void> {
  const { start, end } = dayWindow(from, to);
  const table = SERIES[series].table;
  await sql.begin(async (tx) => {
    await tx`DELETE FROM store.intraday_day
      WHERE series = ${series} AND instrument_id IN ${tx(ids as number[])}
        AND day BETWEEN ${from} AND ${to}`;
    await tx`
      INSERT INTO store.intraday_day
        (series, instrument_id, day, rows, first_ts, last_ts, vendor, feed, fetched_at, batch_id)
      SELECT ${series}, instrument_id, (ts AT TIME ZONE 'America/New_York')::date, count(*)::int,
             min(ts), max(ts), ${batch.vendor}, ${batch.feed}, ${batch.fetchedAt}, ${batch.batchId}
        FROM ${tx(table)}
       WHERE instrument_id IN ${tx(ids as number[])} AND ts >= ${start} AND ts <= ${end}
       GROUP BY 2, 3`;
  });
}

/** Fetches and stores one unit; marks each instrument's month done through `unit.to`. */
export async function ingestIntradayUnit(
  sql: Sql,
  vendor: IntradayVendor,
  series: IntradaySeries,
  unit: IntradayUnit,
  version: number,
): Promise<IntradayCounts> {
  const spec = SERIES[series];
  const ids = new Map(unit.instruments.map((i) => [i.symbol, i.instrumentId]));
  const { start, end } = dayWindow(unit.from, unit.to);
  await ensurePartitions(sql, spec.table, [unit.month, nextMonth(unit.month)]);
  const batch = await openBatch(sql, {
    version,
    vendor: vendor.vendor,
    feed: vendor.feed,
    endpoint: `/v2/stocks/bars?timeframe=${spec.timeframe}&adjustment=raw`,
    request: { symbols: [...ids.keys()], from: unit.from, to: unit.to },
  });
  let inserted = 0;
  let changed = 0;
  const owners = await tickerOwners(sql, [...ids.values()]);
  try {
    const got = await vendor.intradayBars(
      [...ids.keys()],
      spec.timeframe,
      start,
      end,
      async (page) => {
        const rows: { instrumentId: number; row: IntradayRow }[] = [];
        for (const [symbol, list] of page) {
          const id = ids.get(symbol);
          if (id === undefined) continue;
          for (const b of list) {
            const row = toIntradayRow(b);
            const day = nyDate(new Date(row.ts));
            if (day < unit.from || day > unit.to) continue;
            rows.push({ instrumentId: ownerOn(owners, id, day), row });
          }
        }
        const w = await writeRows(sql, spec.table, batch, rows);
        inserted += w.inserted;
        changed += w.changed;
      },
    );
    // The month counts as read for the ticker's former owners too (N837).
    const idList = withFormers(owners, [...ids.values()]);
    await refreshDays(sql, series, idList, unit.from, unit.to, batch);
    const monthStart = `${unit.month}-01`;
    await sql`
      INSERT INTO store.intraday_progress
        (series, instrument_id, month, through, rows, store_version, vendor, feed, fetched_at, batch_id)
      SELECT ${series}, i.id, ${monthStart}::date, ${unit.to}::date,
             coalesce((SELECT sum(d.rows) FROM store.intraday_day d
                        WHERE d.series = ${series} AND d.instrument_id = i.id
                          AND d.day BETWEEN ${monthStart}::date AND ${monthEnd(unit.month)}::date), 0)::int,
             ${version}, ${batch.vendor}, ${batch.feed}, ${batch.fetchedAt}, ${batch.batchId}
        FROM unnest(${sql.array(idList)}::bigint[]) AS i(id)
      ON CONFLICT (series, instrument_id, month) DO UPDATE SET
        through = greatest(intraday_progress.through, excluded.through), rows = excluded.rows,
        store_version = excluded.store_version, fetched_at = excluded.fetched_at,
        batch_id = excluded.batch_id, vendor = excluded.vendor, feed = excluded.feed`;
    await closeBatch(sql, batch, {
      status: 'done',
      requests: got.requests,
      rows: inserted + changed,
    });
    return { requests: got.requests, inserted, changed, units: 1 };
  } catch (e) {
    await closeBatch(sql, batch, { status: 'failed', requests: 0, rows: 0 }).catch(() => {});
    throw e;
  }
}

/**
 * The units still to do (pure over the ledger): for each month in [from, to]
 * and each instrument, the days not yet asked for. With `refetchFrom`, days
 * from then on are asked again (late corrections). With `knownOnlyRecent`,
 * an instrument that already has ledger rows is only asked for the months from
 * `refetchFrom` on (the nightly increment: an unfinished backfill is left to
 * `backfill-minute`), and for a month read only partly before it.
 *
 * The ledger counts a month as read from its first day to `through`, so a unit
 * always starts no later than the first day not yet read (N845): the nightly
 * increment, asking a month the backfill had not reached only for its last days,
 * would have marked the days before them read too.
 */
export function planUnits(
  instruments: readonly ScopeInstrument[],
  done: ReadonlyMap<number, ReadonlyMap<string, string>>,
  range: { from: string; to: string },
  options: { refetchFrom?: string; knownOnlyRecent?: boolean } = {},
): IntradayUnit[] {
  const groups = new Map<string, IntradayUnit>();
  for (const month of monthsBetween(range.from, range.to)) {
    const unitFrom = month === monthOf(range.from) ? range.from : `${month}-01`;
    const unitTo = month === monthOf(range.to) ? range.to : monthEnd(month);
    for (const inst of instruments) {
      const ledger = done.get(inst.instrumentId);
      const through = ledger?.get(month);
      let from = unitFrom;
      if (through !== undefined && through >= unitFrom) from = addDays(through, 1);
      if (options.knownOnlyRecent && ledger && ledger.size > 0) {
        if (!options.refetchFrom) continue;
        const partly = through !== undefined && through < unitTo;
        if (unitTo < options.refetchFrom && !partly) continue;
      }
      if (options.refetchFrom && options.refetchFrom < from) {
        from = options.refetchFrom > unitFrom ? options.refetchFrom : unitFrom;
      }
      if (from > unitTo) continue;
      const key = `${month}|${from}|${unitTo}`;
      const g = groups.get(key) ?? { month, from, to: unitTo, instruments: [] };
      g.instruments.push(inst);
      groups.set(key, g);
    }
  }
  const out: IntradayUnit[] = [];
  for (const g of groups.values()) {
    for (let i = 0; i < g.instruments.length; i += INTRADAY_SYMBOLS)
      out.push({ ...g, instruments: g.instruments.slice(i, i + INTRADAY_SYMBOLS) });
  }
  return out.sort((a, b) => (a.month < b.month ? -1 : a.month > b.month ? 1 : 0));
}

/** The ledger: per instrument, month → through. */
export async function loadLedger(
  sql: Sql,
  series: IntradaySeries,
): Promise<Map<number, Map<string, string>>> {
  const rows = await sql<{ id: string; month: string; through: string }[]>`
    SELECT instrument_id AS id, to_char(month, 'YYYY-MM') AS month, through::text AS through
      FROM store.intraday_progress WHERE series = ${series}`;
  const out = new Map<number, Map<string, string>>();
  for (const r of rows) {
    const id = Number(r.id);
    const m = out.get(id) ?? new Map<string, string>();
    m.set(r.month, r.through);
    out.set(id, m);
  }
  return out;
}

/**
 * Runs `fn` over `items`, `concurrency` at a time, in order of start. After a
 * failure no new item starts; the call waits for those running, then throws
 * the first error (so nothing writes after the run has ended).
 */
export async function pool<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failed: { error: unknown } | null = null;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, () =>
    (async () => {
      while (!failed) {
        const i = next++;
        if (i >= items.length) return;
        try {
          out[i] = await fn(items[i] as T, i);
        } catch (error) {
          failed ??= { error };
        }
      }
    })(),
  );
  await Promise.all(workers);
  if (failed) throw (failed as { error: unknown }).error;
  return out;
}

export async function ingestIntraday(
  sql: Sql,
  vendor: IntradayVendor,
  series: IntradaySeries,
  instruments: readonly ScopeInstrument[],
  range: { from: string; to: string },
  version: number,
  options: {
    refetchFrom?: string;
    knownOnlyRecent?: boolean;
    concurrency?: number;
    /** Told how many units are done of all, at the start and after each (N850). */
    onProgress?: (done: number, total: number) => void;
  } = {},
  log: (line: string) => void = () => {},
): Promise<IntradayCounts> {
  const ledger = await loadLedger(sql, series);
  const units = planUnits(instruments, ledger, range, options);
  const total: IntradayCounts = { requests: 0, inserted: 0, changed: 0, units: 0 };
  log(`${series}: ${units.length} units of work (symbol batches × months) to fetch.`);
  options.onProgress?.(0, units.length);
  await pool(units, options.concurrency ?? 1, async (unit, i) => {
    const c = await ingestIntradayUnit(sql, vendor, series, unit, version);
    total.requests += c.requests;
    total.inserted += c.inserted;
    total.changed += c.changed;
    total.units += 1;
    options.onProgress?.(total.units, units.length);
    log(
      `${series} ${i + 1}/${units.length} (${unit.from} to ${unit.to}, ${unit.instruments.length} symbols): ` +
        `${c.inserted} new, ${c.changed} changed, ${c.requests} requests.`,
    );
  });
  return total;
}

// ---------------------------------------------------------------------------
// Reading

/**
 * The newest New York day the series is held through store-wide (the latest
 * `through` in the ledger), or null when the series was never fetched.
 */
export async function intradayThrough(sql: Sql, series: IntradaySeries): Promise<string | null> {
  const [r] = await sql<{ d: string | null }[]>`
    SELECT max(through)::text AS d FROM store.intraday_progress WHERE series = ${series}`;
  return r?.d ?? null;
}

/**
 * The (instrument, month) units of [from, to] not held: never asked, or asked
 * only partly. Days after `final` (the last day whose bars are final) are not
 * required; without it, days past the store's newest day are not.
 */
export async function missingIntraday(
  sql: Sql,
  series: IntradaySeries,
  ids: readonly number[],
  from: string,
  to: string,
  final?: string,
): Promise<{ instrumentId: number; month: string }[]> {
  if (ids.length === 0) return [];
  const through = final ?? (await intradayThrough(sql, series));
  const end = through === null ? to : to < through ? to : through;
  // Alpaca has nothing before its first day (N893): a warm-up that reaches back further lacks nothing.
  if (from < MINUTE_FROM) from = MINUTE_FROM;
  if (from > end) return [];
  const rows = await sql<{ id: string; month: string; through: string }[]>`
    SELECT instrument_id AS id, to_char(month, 'YYYY-MM') AS month, through::text AS through
      FROM store.intraday_progress
     WHERE series = ${series} AND instrument_id IN ${sql(ids as number[])}
       AND month BETWEEN ${`${monthOf(from)}-01`}::date AND ${`${monthOf(end)}-01`}::date`;
  const have = new Map(rows.map((r) => [`${r.id}|${r.month}`, r.through]));
  const out: { instrumentId: number; month: string }[] = [];
  for (const id of ids) {
    for (const month of monthsBetween(from, end)) {
      const need = month === monthOf(end) ? end : monthEnd(month);
      const got = have.get(`${id}|${month}`);
      if (got === undefined || got < need) out.push({ instrumentId: id, month });
    }
  }
  return out;
}

/** `readIntradayRows` over a ticker's owners in turn, the oldest first (N837). */
export async function readTickerRows(
  sql: Sql,
  series: IntradaySeries,
  owners: readonly number[],
  after: number,
  end: number,
  limit: number,
  inclusive = false,
): Promise<IntradayRow[]> {
  // Joined, never spread into a call: a page of hourly bars reads 300,000 minutes, more arguments
  // than a call can take (N863).
  let out: IntradayRow[] = [];
  for (const id of owners) {
    if (out.length >= limit) break;
    out = out.concat(
      await readIntradayRows(sql, series, id, after, end, limit - out.length, inclusive),
    );
  }
  return out;
}

/** Stored bars of one instrument with start in (after, end], oldest first, at most `limit`. */
export async function readIntradayRows(
  sql: Sql,
  series: IntradaySeries,
  instrumentId: number,
  after: number,
  end: number,
  limit: number,
  inclusive = false,
): Promise<IntradayRow[]> {
  const table = SERIES[series].table;
  const from = new Date(after).toISOString();
  const rows = await sql<
    {
      ts: Date;
      t_text: string | null;
      o: string;
      h: string;
      l: string;
      c: string;
      v: string;
      n: string | null;
      vw: string | null;
    }[]
  >`SELECT ts, t_text, o::text AS o, h::text AS h, l::text AS l, c::text AS c, v::text AS v,
           n::text AS n, vw::text AS vw
      FROM ${sql(table)}
     WHERE instrument_id = ${instrumentId}
       AND ${inclusive ? sql`ts >= ${from}` : sql`ts > ${from}`}
       AND ts <= ${new Date(end).toISOString()}
     ORDER BY ts LIMIT ${limit}`;
  return rows.map((r) => ({
    ts: r.ts.getTime(),
    tText: r.t_text,
    o: r.o,
    h: r.h,
    l: r.l,
    c: r.c,
    v: r.v,
    n: r.n,
    vw: r.vw,
  }));
}
