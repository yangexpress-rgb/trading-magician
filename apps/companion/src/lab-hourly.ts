import {
  LAB_LIBRARY_VERSION,
  nyDate,
  regularSession,
  samePrice,
  type BarRequest,
} from '@tm/domain';
import type postgres from 'postgres';
import type { StudioBarStore } from './backtest-store';
import { LAB_FROM, targets, type Target } from './lab';

/**
 * Pattern Lab's hourly bars (N907, ADR 0230, period `1h` of the common design N898).
 *
 * The bars are the app's own hourly back-test bars from the Mac Studio's market store: regular
 * hours on clock hours (9:30–10:00, then 10–11 … 15–16), the first one opening at the official
 * opening auction, asked as traded (`none`) and then scaled by each day's factor from Pattern
 * Lab's own daily bars (adjusted close ÷ close as traded, the same for volume). So an hourly
 * series joins its daily one exactly, every repair of the daily bars included, and a rule found
 * on them can be back tested as a strategy on hourly bars.
 *
 * Only days lab.bar holds for the stock get hours: the daily vetting (listings, former members,
 * reused tickers) cuts the hours too. New tables only (fit note 3): nothing daily changes.
 */

export const LAB_HOURLY_BAR = '1h';
/** Regular-hours clock-hour bars on a full day. */
export const HOURS_PER_DAY = 7;

export const LAB_HOURLY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS lab.bar_1h (
     instrument_id uuid NOT NULL,
     ts timestamptz NOT NULL,
     day date NOT NULL,
     slot smallint NOT NULL,
     open double precision NOT NULL,
     high double precision NOT NULL,
     low double precision NOT NULL,
     close double precision NOT NULL,
     volume double precision NOT NULL,
     close_raw double precision NOT NULL,
     volume_raw double precision NOT NULL,
     PRIMARY KEY (instrument_id, ts)
   )`,
  `CREATE INDEX IF NOT EXISTS lab_bar_1h_day_idx ON lab.bar_1h (day)`,
  // One row per stock and year laid out: the store version it came from, and what it held.
  `CREATE TABLE IF NOT EXISTS lab.bar_1h_state (
     instrument_id uuid NOT NULL,
     year integer NOT NULL,
     store_version text,
     days integer NOT NULL,
     bars integer NOT NULL,
     note text,
     built_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (instrument_id, year)
   )`,
];

/** One daily bar's factors: adjusted ÷ as traded, for prices and for volume. */
export interface DayFactor {
  price: number;
  volume: number;
}

export interface HourlyRow {
  ts: string;
  day: string;
  slot: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeRaw: number;
  volumeRaw: number;
}

/** The slot of a regular-hours clock-hour bar: 0 for 9:30–10:00, 6 for 15:00–16:00. */
export function hourSlot(startIso: string): number {
  const ny = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric',
    hourCycle: 'h23',
  }).format(new Date(startIso));
  return Number(ny) - 9;
}

/**
 * The store's hourly bars as traded, scaled day by day (pure). A day lab.bar lacks, or whose
 * factor is not a finite positive number, gives no hours.
 */
export function scaleHours(
  bars: readonly {
    start: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }[],
  factors: ReadonlyMap<string, DayFactor>,
): HourlyRow[] {
  const out: HourlyRow[] = [];
  for (const b of bars) {
    const day = nyDate(new Date(b.start));
    const f = factors.get(day);
    if (!f || !(f.price > 0) || !Number.isFinite(f.price)) continue;
    const vf = f.volume > 0 && Number.isFinite(f.volume) ? f.volume : 1;
    const slot = hourSlot(b.start);
    if (slot < 0 || slot >= HOURS_PER_DAY) continue;
    out.push({
      ts: b.start,
      day,
      slot,
      open: b.open * f.price,
      high: b.high * f.price,
      low: b.low * f.price,
      close: b.close * f.price,
      volume: b.volume * vf,
      closeRaw: b.close,
      volumeRaw: b.volume,
    });
  }
  return out;
}

export interface HourlyCheck {
  /** Days with hours whose last hour's close as traded matched the daily close as traded (T1). */
  days: number;
  matched: number;
  /** Days with fewer hours than their session holds (a stock that did not trade an hour). */
  short: number;
  worst: { symbol: string; day: string; hourly: number; daily: number }[];
}

/** The clock-hour bars a regular session holds: 7 on a full day, 4 on a 13:00 close. */
export function hoursIn(day: string): number {
  const s = regularSession(day);
  if (!s) return 0;
  const open = Date.parse(s.open);
  const close = Date.parse(s.close);
  const HOUR = 3_600_000;
  return Math.ceil(close / HOUR) - Math.floor(open / HOUR);
}

/** Each day's last hourly close against the daily close, both as traded (pure). */
export function checkDays(
  symbol: string,
  rows: readonly HourlyRow[],
  daily: ReadonlyMap<string, { closeRaw: number }>,
): HourlyCheck {
  const byDay = new Map<string, HourlyRow[]>();
  for (const r of rows) {
    const list = byDay.get(r.day) ?? [];
    list.push(r);
    byDay.set(r.day, list);
  }
  const out: HourlyCheck = { days: 0, matched: 0, short: 0, worst: [] };
  for (const [day, list] of byDay) {
    const d = daily.get(day);
    if (!d || !Number.isFinite(d.closeRaw)) continue;
    out.days++;
    const hours = hoursIn(day);
    const last = list.reduce((a, b) => (b.slot > a.slot ? b : a));
    if (last.slot === hours - 1 && samePrice(last.closeRaw, d.closeRaw)) out.matched++;
    else out.worst.push({ symbol, day, hourly: last.closeRaw, daily: d.closeRaw });
    if (list.length < hours) out.short++;
  }
  out.worst = out.worst.slice(0, 5);
  return out;
}

export interface HourlyBuildOptions {
  /** Years to lay out (default LAB_FROM's year to this year). */
  from?: number;
  to?: number;
  /** Only these tickers (tests, a first trial). */
  symbols?: readonly string[];
  /** Stock-years asked of the store at once. */
  concurrency?: number;
  /** Lay out again what a state row already says is built. */
  again?: boolean;
  log?: (line: string) => void;
}

export interface HourlyBuildResult {
  storeVersion: string | null;
  stockYears: number;
  built: number;
  skipped: number;
  failed: { symbol: string; year: number; error: string }[];
  bars: number;
  check: HourlyCheck;
}

interface Job {
  t: Target;
  year: number;
}

/** Lays the hourly bars out from the store, stock by stock and year by year. */
export async function buildHourly(
  sql: postgres.Sql,
  store: StudioBarStore,
  options: HourlyBuildOptions = {},
): Promise<HourlyBuildResult> {
  for (const ddl of LAB_HOURLY_SCHEMA) await sql.unsafe(ddl);
  const log = options.log ?? (() => undefined);
  const first = options.from ?? Number(LAB_FROM.slice(0, 4));
  const last = options.to ?? Number(nyDate(new Date()).slice(0, 4));
  const wanted = options.symbols ? new Set(options.symbols) : null;
  // Indices have no trades by the hour (VIX is read from its daily close).
  const all = (await targets(sql)).filter(
    (t) => t.assetClass !== 'index' && (!wanted || wanted.has(t.symbol)),
  );
  const version = await store.version();
  const storeVersion = version?.version ?? null;
  const done = new Set(
    options.again
      ? []
      : (
          await sql<{ k: string }[]>`
            select instrument_id::text || ':' || year as k from lab.bar_1h_state
             where note is null`
        ).map((r) => r.k),
  );
  const jobs: Job[] = [];
  for (const t of all)
    for (let year = first; year <= last; year++)
      if (!done.has(`${t.id}:${year}`)) jobs.push({ t, year });
  const result: HourlyBuildResult = {
    storeVersion,
    stockYears: jobs.length,
    built: 0,
    skipped: 0,
    failed: [],
    bars: 0,
    check: { days: 0, matched: 0, short: 0, worst: [] },
  };
  let next = 0;
  let reported = 0;
  const work = async () => {
    for (;;) {
      const job = jobs[next++];
      if (!job) return;
      try {
        const n = await buildOne(sql, store, job, storeVersion, result);
        if (n === null) result.skipped++;
        else {
          result.built++;
          result.bars += n;
        }
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
        result.failed.push({ symbol: job.t.symbol, year: job.year, error: message });
        await sql`
          insert into lab.bar_1h_state (instrument_id, year, store_version, days, bars, note)
          values (${job.t.id}::uuid, ${job.year}, ${storeVersion}, 0, 0, ${message})
          on conflict (instrument_id, year) do update
             set store_version = excluded.store_version, days = 0, bars = 0,
                 note = excluded.note, built_at = now()`;
      }
      const doneJobs = result.built + result.skipped + result.failed.length;
      if (doneJobs - reported >= 100 || doneJobs === jobs.length) {
        reported = doneJobs;
        log(`lab hourly: ${doneJobs} of ${jobs.length} stock-years, ${result.bars} bars`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 4) }, work));
  result.check.worst = result.check.worst.slice(0, 20);
  return result;
}

/** One stock-year: null when lab.bar holds no day of it. */
async function buildOne(
  sql: postgres.Sql,
  store: StudioBarStore,
  { t, year }: Job,
  storeVersion: string | null,
  result: HourlyBuildResult,
): Promise<number | null> {
  const daily = await sql<
    {
      day: string;
      close: number;
      close_raw: number | null;
      volume: number;
      volume_raw: number | null;
    }[]
  >`
    select day::text as day, close, close_raw, volume, volume_raw from lab.bar
     where instrument_id = ${t.id}::uuid and bar_size = '1d'
       and day between ${`${year}-01-01`}::date and ${`${year}-12-31`}::date
     order by day`;
  if (daily.length === 0) return null;
  const factors = new Map<string, DayFactor>();
  const closes = new Map<string, { closeRaw: number }>();
  for (const d of daily) {
    if (d.close_raw === null || !(d.close_raw > 0)) continue;
    factors.set(d.day, {
      price: d.close / d.close_raw,
      volume: d.volume_raw && d.volume_raw > 0 ? d.volume / d.volume_raw : 1,
    });
    closes.set(d.day, { closeRaw: d.close_raw });
  }
  const request: BarRequest = {
    instrumentId: t.id,
    symbol: t.symbol,
    assetClass: t.assetClass as BarRequest['assetClass'],
    interval: '1h',
    from: (daily[0] as { day: string }).day,
    to: (daily.at(-1) as { day: string }).day,
    adjustment: 'none',
    session: 'regular',
  };
  const series = await store.bars.getBars(request);
  const rows = scaleHours(
    series.bars.map((b) => ({
      start: b.start,
      open: b.open.toNumber(),
      high: b.high.toNumber(),
      low: b.low.toNumber(),
      close: b.close.toNumber(),
      volume: b.volume.toNumber(),
    })),
    factors,
  );
  const check = checkDays(t.symbol, rows, closes);
  result.check.days += check.days;
  result.check.matched += check.matched;
  result.check.short += check.short;
  if (result.check.worst.length < 200) result.check.worst.push(...check.worst);
  const days = new Set(rows.map((r) => r.day)).size;
  await sql.begin(async (tx) => {
    await tx`
      delete from lab.bar_1h where instrument_id = ${t.id}::uuid
         and day between ${`${year}-01-01`}::date and ${`${year}-12-31`}::date`;
    for (let i = 0; i < rows.length; i += 2_000) {
      const part = rows.slice(i, i + 2_000).map((r) => ({
        instrument_id: t.id,
        ts: r.ts,
        day: r.day,
        slot: r.slot,
        open: r.open,
        high: r.high,
        low: r.low,
        close: r.close,
        volume: r.volume,
        close_raw: r.closeRaw,
        volume_raw: r.volumeRaw,
      }));
      await tx`insert into lab.bar_1h ${tx(part)}`;
    }
    await tx`
      insert into lab.bar_1h_state (instrument_id, year, store_version, days, bars, note)
      values (${t.id}::uuid, ${year}, ${storeVersion}, ${days}, ${rows.length}, null)
      on conflict (instrument_id, year) do update
         set store_version = excluded.store_version, days = excluded.days,
             bars = excluded.bars, note = null, built_at = now()`;
  });
  return rows.length;
}

/** What is laid out: stock-years, bars, the newest store version, failures by note. */
export async function hourlyStatus(sql: postgres.Sql): Promise<Record<string, unknown>> {
  for (const ddl of LAB_HOURLY_SCHEMA) await sql.unsafe(ddl);
  const [s] = await sql<
    { stock_years: number; bars: number; stocks: number; failed: number; versions: string[] }[]
  >`
    select count(*)::int as stock_years, coalesce(sum(bars), 0)::int as bars,
           count(distinct instrument_id)::int as stocks,
           count(*) filter (where note is not null)::int as failed,
           array_agg(distinct store_version) filter (where store_version is not null) as versions
      from lab.bar_1h_state`;
  return { library: LAB_LIBRARY_VERSION, ...s };
}
