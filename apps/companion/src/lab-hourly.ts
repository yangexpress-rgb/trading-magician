import { LAB_PRICE_SOURCES } from './lab-former';
import {
  alignAsOf,
  computeOwnFeatures,
  crossRanks,
  hourlyExtras,
  LAB_HOURLY_DAILY,
  LAB_HOURLY_DAILY_MARKET,
  LAB_LIBRARY_VERSION,
  LAB_MARKET,
  LAB_RANKED,
  labColumns,
  labIntradayColumns,
  marketColumn,
  nyDate,
  priorDayIndex,
  regularSession,
  samePrice,
  type BarRequest,
  type LabBarSeries,
  type LabColumn,
  type LabIntradayPeriod,
  LAB_1M_STOCKS,
  LAB_EVENT_NAMED,
} from '@tm/domain';
import type postgres from 'postgres';
import type { StudioBarStore } from './backtest-store';
import { LAB_FROM, LAB_GROUP, loadSeries, targets, type Target } from './lab';

/**
 * Pattern Lab's hourly bars (N912, ADR 0230, period `1h` of the common design N898).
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

/**
 * A bar size within the day that Pattern Lab lays out (N912 hourly, N915 5-minute): the store's
 * interval, its own tables (`lab.bar_1h`, `lab.bar_5m` …) and how a bar's start names its slot.
 */
export interface IntradayBar {
  period: LabIntradayPeriod;
  /** Words for the log. */
  words: string;
  /** The slot of a regular-hours bar from its start: 0 for the first of the day. */
  slotOf: (startIso: string) => number;
  /** How many bars a regular session holds. */
  barsIn: (day: string) => number;
}

/** `lab.<name>_<period>`: the period's own table. */
export const intradayTable = (bar: Pick<IntradayBar, 'period'>, name: string) =>
  `lab.${name}_${bar.period}`;

export function intradaySchema(bar: Pick<IntradayBar, 'period'>): string[] {
  const t = (name: string) => intradayTable(bar, name);
  const p = bar.period;
  return [
    `CREATE TABLE IF NOT EXISTS ${t('bar')} (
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
    `CREATE INDEX IF NOT EXISTS lab_bar_${p}_day_idx ON ${t('bar')} (day)`,
    // One row per stock and year laid out: the store version it came from, and what it held.
    `CREATE TABLE IF NOT EXISTS ${t('bar_state')} (
     instrument_id uuid NOT NULL,
     year integer NOT NULL,
     store_version text,
     days integer NOT NULL,
     bars integer NOT NULL,
     note text,
     built_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (instrument_id, year)
   )`,
    // The print of the year's daily bars the stock-year was scaled by (nightly refresh, N938).
    `ALTER TABLE ${t('bar_state')} ADD COLUMN IF NOT EXISTS factors text`,
  ];
}

/**
 * A print of one stock-year's daily bars in lab.bar (N938): any change to a day's close, volume
 * or their as-traded values (a correction, a dividend re-adjustment, a new day) changes it, so
 * the nightly refresh lays out again just the stock-years whose daily bars moved. Read in SQL
 * the same way when a stock-year is built and when the refresh compares.
 */
export const DAILY_PRINT = `md5(string_agg(
  day::text || ':' || close::text || ':' || coalesce(close_raw::text, '') || ':' ||
  volume::text || ':' || coalesce(volume_raw::text, ''), ',' order by day))`;

/** The hourly tables (N912). */
export const LAB_HOURLY_SCHEMA = intradaySchema({ period: '1h' });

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
  bar: Pick<IntradayBar, 'slotOf' | 'barsIn'> = { slotOf: hourSlot, barsIn: () => HOURS_PER_DAY },
): HourlyRow[] {
  const out: HourlyRow[] = [];
  for (const b of bars) {
    const day = nyDate(new Date(b.start));
    const f = factors.get(day);
    if (!f || !(f.price > 0) || !Number.isFinite(f.price)) continue;
    const vf = f.volume > 0 && Number.isFinite(f.volume) ? f.volume : 1;
    const slot = bar.slotOf(b.start);
    if (slot < 0 || slot >= bar.barsIn(day)) continue;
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

/**
 * The ticker to ask the market store for when it does not hold a stock under
 * its own: a stock Pattern Lab stitches from several feed tickers
 * (`LAB_PRICE_SOURCES`) may be held under its newest one, as BHGE's days,
 * BHI's included, are under BKR.
 */
export function storeSymbol(symbol: string): string {
  const source = LAB_PRICE_SOURCES.find((s) => s.symbol === symbol);
  return source?.segments.at(-1)?.ticker ?? symbol;
}

export interface HourlyCheck {
  /** Days with hours whose last hour's close as traded matched the daily close as traded (T1). */
  days: number;
  matched: number;
  /** Days with fewer hours than their session holds (a stock that did not trade an hour). */
  short: number;
  /** The days whose last hour differs most from the daily close, largest first. */
  worst: { symbol: string; day: string; hourly: number; daily: number }[];
}

const gapOf = (w: { hourly: number; daily: number }) => Math.abs(w.hourly / w.daily - 1);
const largestFirst = (list: HourlyCheck['worst'], n: number) =>
  [...list].sort((a, b) => gapOf(b) - gapOf(a)).slice(0, n);

/** The clock-hour bars a regular session holds: 7 on a full day, 4 on a 13:00 close. */
export function hoursIn(day: string): number {
  const s = regularSession(day);
  if (!s) return 0;
  const open = Date.parse(s.open);
  const close = Date.parse(s.close);
  const HOUR = 3_600_000;
  return Math.ceil(close / HOUR) - Math.floor(open / HOUR);
}

const nyMinutes = (startIso: string) => {
  const [h, m] = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  })
    .format(new Date(startIso))
    .split(':')
    .map(Number);
  return (h as number) * 60 + (m as number);
};

/** The slot of a regular-hours 5-minute bar: 0 for 9:30–9:35, 77 for 15:55–16:00. */
export function fiveMinuteSlot(startIso: string): number {
  return Math.floor((nyMinutes(startIso) - 570) / 5);
}

/** The 5-minute bars a regular session holds: 78 on a full day, 42 on a 13:00 close. */
export function fiveMinutesIn(day: string): number {
  const s = regularSession(day);
  if (!s) return 0;
  return Math.round((Date.parse(s.close) - Date.parse(s.open)) / 300_000);
}

export const HOURLY_BARS: IntradayBar = {
  period: '1h',
  words: 'hourly',
  slotOf: hourSlot,
  barsIn: hoursIn,
};
export const FIVE_MINUTE_BARS: IntradayBar = {
  period: '5m',
  words: '5-minute',
  slotOf: fiveMinuteSlot,
  barsIn: fiveMinutesIn,
};
/** The slot of a regular-hours 1-minute bar: 0 for 9:30, 389 for 15:59. */
export function minuteSlot(startIso: string): number {
  return nyMinutes(startIso) - 570;
}

/** The 1-minute bars a regular session holds: 390 on a full day, 210 on a 13:00 close. */
export function minutesIn(day: string): number {
  const s = regularSession(day);
  if (!s) return 0;
  return Math.round((Date.parse(s.close) - Date.parse(s.open)) / 60_000);
}

/**
 * Fills the minutes inside a day that had no round-lot trade (pure). The store's 1-minute bars
 * leave out odd lots, so a high-priced stock misses many minutes (BKNG about 150 of 390 a day in
 * 2024); without a fill, "N bars back" would reach N trades back, not N minutes. A minute after
 * the day's first trade with no bar of its own takes the bar before's close as its open, high,
 * low and close, with no volume. Minutes before the day's first trade stay out: filling them
 * would need a later price.
 */
export function fillMinutes(rows: readonly HourlyRow[]): HourlyRow[] {
  const out: HourlyRow[] = [];
  for (const r of rows) {
    const prev = out.at(-1);
    if (prev && prev.day === r.day) {
      const t0 = Date.parse(prev.ts);
      for (let slot = prev.slot + 1; slot < r.slot; slot++) {
        out.push({
          ts: new Date(t0 + (slot - prev.slot) * 60_000).toISOString(),
          day: r.day,
          slot,
          open: prev.close,
          high: prev.close,
          low: prev.close,
          close: prev.close,
          volume: 0,
          closeRaw: prev.closeRaw,
          volumeRaw: 0,
        });
      }
    }
    out.push(r);
  }
  return out;
}

/**
 * The minutes after the day's last trade up to the close (pure), carried as in `fillMinutes`, so
 * that every day after its first trade holds its session's minutes.
 */
export function fillMinutesToClose(rows: readonly HourlyRow[], barsIn: (day: string) => number) {
  const out: HourlyRow[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as HourlyRow;
    out.push(r);
    const next = rows[i + 1];
    if (next && next.day === r.day) continue;
    const t0 = Date.parse(r.ts);
    for (let slot = r.slot + 1; slot < barsIn(r.day); slot++) {
      out.push({
        ...r,
        ts: new Date(t0 + (slot - r.slot) * 60_000).toISOString(),
        slot,
        open: r.close,
        high: r.close,
        low: r.close,
        volume: 0,
        volumeRaw: 0,
      });
    }
  }
  return out;
}

export const ONE_MINUTE_BARS: IntradayBar = {
  period: '1m',
  words: '1-minute',
  slotOf: minuteSlot,
  barsIn: minutesIn,
};
export const INTRADAY_BARS: Record<LabIntradayPeriod, IntradayBar> = {
  '1h': HOURLY_BARS,
  '5m': FIVE_MINUTE_BARS,
  '1m': ONE_MINUTE_BARS,
};

/** Sessions of a stock's first year that choose 1-minute stocks when there is no year before. */
export const MINUTE_CHOICE_SESSIONS = 20;

/**
 * The stocks that get 1-minute bars in a year (N916), with the day their bars start: the
 * `LAB_1M_STOCKS` S&P 500 members with the most dollar volume a day (as traded) over the year
 * before, members on the year's first session, SPY and QQQ for the market context, and the
 * ETFs an event may be looked for on (N976). Chosen
 * only from days before the bars, so the choice looks at nothing it then tests. The first year
 * has no year before: its first 20 sessions choose, and its bars start the session after them.
 */
export async function minuteUniverse(
  sql: postgres.Sql,
  year: number,
): Promise<Map<string, string>> {
  const first = Number(LAB_FROM.slice(0, 4));
  const sessions = await sql<{ day: string }[]>`
    select distinct day::text as day from lab.bar
     where bar_size = '1d' and day between ${`${year === first ? year : year - 1}-01-01`}::date
       and ${`${year}-12-31`}::date
     order by day`;
  const inYear = sessions.map((d) => d.day).filter((d) => d >= `${year}-01-01`);
  const start = year === first ? inYear[MINUTE_CHOICE_SESSIONS] : (inYear[0] as string | undefined);
  if (!start) return new Map();
  const windowFrom = year === first ? `${year}-01-01` : `${year - 1}-01-01`;
  const rows = await sql<{ id: string }[]>`
    select b.instrument_id::text as id from lab.bar b
     where b.bar_size = '1d' and b.day >= ${windowFrom}::date and b.day < ${start}::date
       and b.close_raw > 0 and b.volume_raw > 0
       and exists (select 1 from lab.pattern_membership p
                    where p.group_id = ${LAB_GROUP} and p.instrument_id = b.instrument_id
                      and p.from_date <= ${start}::date
                      and (p.to_date is null or ${start}::date < p.to_date))
     group by b.instrument_id
    having count(*) >= 10
     order by avg(b.close_raw * b.volume_raw) desc
     limit ${LAB_1M_STOCKS}`;
  const out = new Map(rows.map((r) => [r.id, start]));
  // And the ETFs an event may be looked for on (v3 §9 step 5, N976), read as context symbols.
  const market = await sql<{ id: string }[]>`
    select i.id::text as id from companion.instrument i where i.symbol in ('SPY', 'QQQ')
    union
    select c.instrument_id::text as id from lab.context_symbol c
     where c.symbol in ${sql([...LAB_EVENT_NAMED].filter((x) => x !== 'VIX'))}`.catch(
    async () => sql<{ id: string }[]>`
      select i.id::text as id from companion.instrument i where i.symbol in ('SPY', 'QQQ')`,
  );
  for (const m of market) out.set(m.id, start);
  return out;
}

/** Each day's last intraday close against the daily close, both as traded (pure). */
export function checkDays(
  symbol: string,
  rows: readonly HourlyRow[],
  daily: ReadonlyMap<string, { closeRaw: number }>,
  bar: IntradayBar = HOURLY_BARS,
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
    const hours = bar.barsIn(day);
    const last = list.reduce((a, b) => (b.slot > a.slot ? b : a));
    if (last.slot === hours - 1 && samePrice(last.closeRaw, d.closeRaw)) out.matched++;
    else out.worst.push({ symbol, day, hourly: last.closeRaw, daily: d.closeRaw });
    if (list.length < hours) out.short++;
  }
  out.worst = largestFirst(out.worst, 5);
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
  /** Only these stock-years (`instrument id:year`), built or not: the nightly refresh (N938). */
  only?: ReadonlySet<string>;
  /** The bar size (default hourly). */
  bar?: IntradayBar;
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
  /** The first day to lay out, when not the year's first (1-minute bars' first year). */
  from?: string;
}

/** Lays the hourly bars out from the store, stock by stock and year by year. */
export async function buildHourly(
  sql: postgres.Sql,
  store: StudioBarStore,
  options: HourlyBuildOptions = {},
): Promise<HourlyBuildResult> {
  const bar = options.bar ?? HOURLY_BARS;
  const state = sql.unsafe(intradayTable(bar, 'bar_state'));
  for (const ddl of intradaySchema(bar)) await sql.unsafe(ddl);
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
    options.again || options.only
      ? []
      : (
          await sql<{ k: string }[]>`
            select instrument_id::text || ':' || year as k from ${state}
             where note is null`
        ).map((r) => r.k),
  );
  const jobs: Job[] = [];
  for (let year = first; year <= last; year++) {
    // 1-minute bars: only each year's most traded members (N916), and what is laid out again also
    // holds the stock-years already here: a corrected price can take a stock off the year's list,
    // and its bars must still follow lab.bar (N978).
    const chosen = bar.period === '1m' ? await minuteUniverse(sql, year) : null;
    const start = chosen ? [...chosen.values()][0] : undefined;
    const kept = new Set(
      chosen && (options.again || options.only)
        ? (
            await sql<{ id: string }[]>`
              select instrument_id::text as id from ${state} where year = ${year} and bars > 0`
          ).map((r) => r.id)
        : [],
    );
    for (const t of all) {
      if (done.has(`${t.id}:${year}`)) continue;
      if (options.only && !options.only.has(`${t.id}:${year}`)) continue;
      if (!chosen) jobs.push({ t, year });
      else if (start && (chosen.has(t.id) || kept.has(t.id))) {
        const from = chosen.get(t.id) ?? start;
        jobs.push(from > `${year}-01-01` ? { t, year, from } : { t, year });
      }
    }
  }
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
        const n = await buildOne(sql, store, bar, job, storeVersion, result);
        if (n === null) result.skipped++;
        else {
          result.built++;
          result.bars += n;
        }
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
        result.failed.push({ symbol: job.t.symbol, year: job.year, error: message });
        await sql`
          insert into ${sql.unsafe(intradayTable(bar, 'bar_state'))}
            (instrument_id, year, store_version, days, bars, note)
          values (${job.t.id}::uuid, ${job.year}, ${storeVersion}, 0, 0, ${message})
          on conflict (instrument_id, year) do update
             set store_version = excluded.store_version, days = 0, bars = 0,
                 note = excluded.note, built_at = now()`;
      }
      const doneJobs = result.built + result.skipped + result.failed.length;
      if (doneJobs - reported >= 100 || doneJobs === jobs.length) {
        reported = doneJobs;
        log(`lab ${bar.words}: ${doneJobs} of ${jobs.length} stock-years, ${result.bars} bars`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 4) }, work));
  return result;
}

/** One stock-year: null when lab.bar holds no day of it. */
async function buildOne(
  sql: postgres.Sql,
  store: StudioBarStore,
  bar: IntradayBar,
  { t, year, from }: Job,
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
       and day between ${from ?? `${year}-01-01`}::date and ${`${year}-12-31`}::date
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
    interval: bar.period,
    from: (daily[0] as { day: string }).day,
    to: (daily.at(-1) as { day: string }).day,
    adjustment: 'none',
    session: 'regular',
  };
  const raw =
    bar.period === '1m' ? await storeMinutes(store, request) : await storeBars(store, request);
  const scaled = scaleHours(raw, factors, bar);
  // Missing 1-minute bars are minutes with no round-lot trade: carried (N916).
  const rows = bar.period === '1m' ? fillMinutesToClose(fillMinutes(scaled), bar.barsIn) : scaled;
  const check = checkDays(t.symbol, rows, closes, bar);
  result.check.days += check.days;
  result.check.matched += check.matched;
  result.check.short += check.short;
  result.check.worst = largestFirst([...result.check.worst, ...check.worst], 20);
  const days = new Set(rows.map((r) => r.day)).size;
  await sql.begin(async (tx) => {
    await tx`
      delete from ${tx.unsafe(intradayTable(bar, 'bar'))} where instrument_id = ${t.id}::uuid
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
      await tx`insert into ${tx.unsafe(intradayTable(bar, 'bar'))} ${tx(part)}`;
    }
    const [print] = await tx<{ p: string | null }[]>`
      select ${tx.unsafe(DAILY_PRINT)} as p from lab.bar
       where instrument_id = ${t.id}::uuid and bar_size = '1d'
         and day between ${`${year}-01-01`}::date and ${`${year}-12-31`}::date`;
    await tx`
      insert into ${tx.unsafe(intradayTable(bar, 'bar_state'))}
        (instrument_id, year, store_version, days, bars, note, factors)
      values (${t.id}::uuid, ${year}, ${storeVersion}, ${days}, ${rows.length}, null,
              ${print?.p ?? null})
      on conflict (instrument_id, year) do update
         set store_version = excluded.store_version, days = excluded.days,
             bars = excluded.bars, note = null, factors = excluded.factors, built_at = now()`;
  });
  return rows.length;
}

type RawBar = {
  start: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

/** The app's own hourly or 5-minute bars from the store, as traded. */
async function storeBars(store: StudioBarStore, request: BarRequest): Promise<RawBar[]> {
  const series = await store.bars.getBars(request).catch((error: unknown) => {
    const other = storeSymbol(request.symbol);
    if (other === request.symbol) throw error;
    return store.bars.getBars({ ...request, symbol: other });
  });
  return series.bars.map((b) => ({
    start: b.start,
    open: b.open.toNumber(),
    high: b.high.toNumber(),
    low: b.low.toNumber(),
    close: b.close.toNumber(),
    volume: b.volume.toNumber(),
  }));
}

/**
 * The store's 1-minute bars, as traded (N916). The first minute opens at its first trade, not at
 * the opening auction as the hourly and 5-minute bars do.
 */
async function storeMinutes(store: StudioBarStore, request: BarRequest): Promise<RawBar[]> {
  if (!store.minutes) throw new Error('This market store has no 1-minute bars for Pattern Lab yet');
  const read = (symbol: string) =>
    (store.minutes as NonNullable<StudioBarStore['minutes']>)(symbol, request.from, request.to);
  const rows = await read(request.symbol).catch((error: unknown) => {
    const other = storeSymbol(request.symbol);
    if (other === request.symbol) throw error;
    return read(other);
  });
  return rows.map((b) => ({ start: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v }));
}

/** What is laid out: stock-years, bars, the newest store version, failures by note. */
export async function hourlyStatus(
  sql: postgres.Sql,
  bar: IntradayBar = HOURLY_BARS,
): Promise<Record<string, unknown>> {
  for (const ddl of intradaySchema(bar)) await sql.unsafe(ddl);
  const [s] = await sql<
    { stock_years: number; bars: number; stocks: number; failed: number; versions: string[] }[]
  >`
    select count(*)::int as stock_years, coalesce(sum(bars), 0)::int as bars,
           count(distinct instrument_id)::int as stocks,
           count(*) filter (where note is not null)::int as failed,
           array_agg(distinct store_version) filter (where store_version is not null) as versions
      from ${sql.unsafe(intradayTable(bar, 'bar_state'))}`;
  return { library: LAB_LIBRARY_VERSION, bar: bar.period, ...s };
}

/* ---------- Features, ranks and market context on hourly bars (N913) ---------- */

export function intradayDerivedSchema(bar: Pick<IntradayBar, 'period'>): string[] {
  const t = (name: string) => intradayTable(bar, name);
  const p = bar.period;
  return [
    `CREATE TABLE IF NOT EXISTS ${t('column_manifest')} (
     version integer NOT NULL,
     idx integer NOT NULL,
     key text NOT NULL,
     kind text NOT NULL,
     family text NOT NULL,
     params jsonb NOT NULL,
     label text NOT NULL,
     PRIMARY KEY (version, idx)
   )`,
    `CREATE TABLE IF NOT EXISTS ${t('feature')} (
     instrument_id uuid NOT NULL,
     version integer NOT NULL,
     ts timestamptz NOT NULL,
     day date NOT NULL,
     v bytea NOT NULL,
     PRIMARY KEY (instrument_id, version, ts)
   )`,
    `CREATE INDEX IF NOT EXISTS lab_feature_${p}_ts_idx ON ${t('feature')} (version, ts)`,
    `CREATE TABLE IF NOT EXISTS ${t('feature_rank')} (
     instrument_id uuid NOT NULL,
     version integer NOT NULL,
     ts timestamptz NOT NULL,
     v bytea NOT NULL,
     PRIMARY KEY (version, ts, instrument_id)
   )`,
    `CREATE TABLE IF NOT EXISTS ${t('market')} (
     version integer NOT NULL,
     ts timestamptz NOT NULL,
     v bytea NOT NULL,
     PRIMARY KEY (version, ts)
   )`,
  ];
}

/** Calendar months from one day to another, as [first, last] day pairs (pure). */
export function months(from: string | null, to: string | null): [string, string][] {
  if (!from || !to) return [];
  const out: [string, string][] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const endY = Number(to.slice(0, 4));
  const endM = Number(to.slice(5, 7));
  while (y < endY || (y === endY && m <= endM)) {
    const mm = String(m).padStart(2, '0');
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    out.push([`${y}-${mm}-01`, `${y}-${mm}-${String(last).padStart(2, '0')}`]);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

const TS_TEXT = `to_char(ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
/**
 * A row of values as stored: float32, little-endian, NaN for unknown (`bytea`, so the engine reads
 * a year of rows with one `numpy.frombuffer`). Infinities are unknown too.
 */
export function packRow(values: ArrayLike<number>): string {
  const f = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const x = values[i] as number;
    f[i] = Number.isFinite(x) ? x : NaN;
  }
  return `\\x${Buffer.from(f.buffer).toString('hex')}`;
}

/** A stored row back as numbers. */
export function unpackRow(b: Uint8Array): Float32Array {
  const copy = new Uint8Array(b);
  return new Float32Array(copy.buffer, 0, copy.length / 4);
}
const numOf = (x: number | null | undefined) => (x === null || x === undefined ? NaN : x);

export interface HourlySeries extends LabBarSeries {
  /** Each bar's start (UTC ISO), its New York day and its slot. */
  ts: readonly string[];
  slot: Int16Array;
}

/** One stock's hourly bars, in order. */
export async function loadHourly(
  sql: postgres.Sql,
  id: string,
  bar: Pick<IntradayBar, 'period'> = HOURLY_BARS,
): Promise<HourlySeries> {
  const B = sql.unsafe(intradayTable(bar, 'bar'));
  const rows = await sql<
    {
      ts: string;
      day: string;
      slot: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      close_raw: number;
      volume_raw: number;
    }[]
  >`
    select ${sql.unsafe(TS_TEXT)} as ts, day::text as day, slot, open, high, low, close, volume,
           close_raw, volume_raw
      from ${B} where instrument_id = ${id}::uuid order by ts`;
  const f = (pick: (r: (typeof rows)[number]) => number) => Float64Array.from(rows, pick);
  return {
    ts: rows.map((r) => r.ts),
    days: rows.map((r) => r.day),
    slot: Int16Array.from(rows, (r) => r.slot),
    open: f((r) => r.open),
    high: f((r) => r.high),
    low: f((r) => r.low),
    close: f((r) => r.close),
    volume: f((r) => r.volume),
    closeRaw: f((r) => r.close_raw),
    volumeRaw: f((r) => r.volume_raw),
  };
}

/**
 * Every hourly column of one stock but the ranked and market ones (pure): the library in hours,
 * the hour and the move since the open, and the carried daily features as at the close before.
 */
export function hourlyOwnRows(
  s: HourlySeries,
  daily: { days: readonly string[]; v: readonly (readonly (number | null)[])[] },
): Float64Array[] {
  const columns = labColumns().filter((c) => c.kind === 'own');
  const own = computeOwnFeatures(s, columns);
  const { hour, sinceOpen } = hourlyExtras(s);
  const at = new Map(columns.map((c, i) => [c.key, i]));
  const prior = priorDayIndex(s.days, daily.days);
  const carried = LAB_HOURLY_DAILY.map((key) => {
    const k = at.get(key) as number;
    const out = new Float64Array(s.close.length).fill(NaN);
    for (let i = 0; i < out.length; i++) {
      const j = prior[i] as number;
      if (j >= 0) out[i] = numOf(daily.v[j]?.[k]);
    }
    return out;
  });
  return [...own, hour, sinceOpen, ...carried];
}

async function ensureIntradayManifest(
  sql: postgres.Sql,
  bar: Pick<IntradayBar, 'period'>,
): Promise<LabColumn[]> {
  for (const ddl of intradayDerivedSchema(bar)) await sql.unsafe(ddl);
  const columns = labIntradayColumns(bar.period);
  const manifest = sql.unsafe(intradayTable(bar, 'column_manifest'));
  const [have] = await sql<{ n: number }[]>`
    select count(*)::int as n from ${manifest} where version = ${LAB_LIBRARY_VERSION}`;
  if ((have?.n ?? 0) !== columns.length) {
    await sql`delete from ${sql.unsafe(intradayTable(bar, 'column_manifest'))} where version = ${LAB_LIBRARY_VERSION}`;
    for (const [idx, c] of columns.entries())
      await sql`
        insert into ${sql.unsafe(intradayTable(bar, 'column_manifest'))} (version, idx, key, kind, family, params, label)
        values (${LAB_LIBRARY_VERSION}, ${idx}, ${c.key}, ${c.kind}, ${c.family},
          ${JSON.stringify(c.params)}::text::jsonb, ${c.label})`;
  }
  return columns;
}

export interface HourlyDerivedResult {
  instruments: number;
  featureRows: number;
  rankHours: number;
  marketHours: number;
  /** How long each step took, in seconds (N978). */
  seconds: { features: number; ranks: number; market: number };
}

/**
 * Works out, from lab.bar_1h, every stock's hourly features, then each hour's ranks over that
 * day's members and the market context. Whole tables, stock by stock and year by year; the old
 * rows of a stock are replaced in one transaction.
 */
/** The earliest of the days, null if any is null (all days), `none` when there are none (pure). */
export function earliestDay(days: readonly (string | null)[], none: string): string | null {
  if (days.length === 0) return none;
  let out = none;
  for (const d of days) {
    if (d === null) return null;
    if (d < out) out = d;
  }
  return out;
}

export async function buildHourlyDerived(
  sql: postgres.Sql,
  options: {
    symbols?: readonly string[];
    bar?: IntradayBar;
    log?: (line: string) => void;
    /**
     * The nightly refresh (N938): only these stocks, each from its day (null: all its days),
     * then the ranks and the market context from the earliest of those days on.
     */
    since?: ReadonlyMap<string, string | null>;
  } = {},
): Promise<HourlyDerivedResult> {
  const log = options.log ?? (() => undefined);
  const bar = options.bar ?? HOURLY_BARS;
  const T = (name: string) => sql.unsafe(intradayTable(bar, name));
  const columns = await ensureIntradayManifest(sql, bar);
  const all = await targets(sql);
  const wanted = options.symbols ? new Set(options.symbols) : null;
  const held = new Set(
    (
      await sql<{ id: string }[]>`
        select distinct instrument_id::text as id from ${T('bar_state')} where bars > 0`
    ).map((r) => r.id),
  );
  const since = options.since ?? null;
  const stocks = all.filter(
    (t) => held.has(t.id) && (!wanted || wanted.has(t.symbol)) && (!since || since.has(t.id)),
  );
  // The first day whose ranks and market context change: null for all of them, NOTHING when
  // a refresh changed no stock.
  const NOTHING = '9999-12-31';
  const firstDay: string | null = since ? earliestDay([...since.values()], NOTHING) : null;
  const dailyOwn = labColumns().filter((c) => c.kind === 'own').length;
  const result: HourlyDerivedResult = {
    instruments: 0,
    featureRows: 0,
    rankHours: 0,
    marketHours: 0,
    seconds: { features: 0, ranks: 0, market: 0 },
  };
  let stepFrom = Date.now();
  const step = (name: keyof HourlyDerivedResult['seconds']) => {
    result.seconds[name] = Math.round((Date.now() - stepFrom) / 1000);
    stepFrom = Date.now();
  };

  for (const t of stocks) {
    const day = since?.get(t.id) ?? null;
    // The whole history is read even for a refresh: running sums and Wilder's smoothing, started
    // from a later bar, round differently in the last bit, and a refreshed row must be the very
    // bytes a full rebuild writes. Only the rows from the day on are written again.
    const s = await loadHourly(sql, t.id, bar);
    if (s.ts.length === 0) continue;
    let start = 0;
    if (day) while (start < s.days.length && (s.days[start] as string) < day) start++;
    const daily = await sql<{ day: string; v: (number | null)[] }[]>`
      select day::text as day, v from lab.feature
       where instrument_id = ${t.id}::uuid and bar_size = '1d' and version = ${LAB_LIBRARY_VERSION}
       order by day`;
    const cols = hourlyOwnRows(s, {
      days: daily.map((d) => d.day),
      v: daily.map((d) => d.v.slice(0, dailyOwn)),
    });
    await sql.begin(async (tx) => {
      await tx`delete from ${tx.unsafe(intradayTable(bar, 'feature'))} where instrument_id = ${t.id}::uuid and version = ${LAB_LIBRARY_VERSION}
                 ${day ? tx`and day >= ${day}::date` : tx``}`;
      for (let i = start; i < s.ts.length; i += 2_000) {
        const end = Math.min(s.ts.length, i + 2_000);
        const ts: string[] = [];
        const days: string[] = [];
        const vs: string[] = [];
        for (let k = i; k < end; k++) {
          ts.push(s.ts[k] as string);
          days.push(s.days[k] as string);
          vs.push(packRow(cols.map((c) => c[k] as number)));
        }
        await tx`
          insert into ${tx.unsafe(intradayTable(bar, 'feature'))} (instrument_id, version, ts, day, v)
          select ${t.id}::uuid, ${LAB_LIBRARY_VERSION}, ts, day, v from unnest(
            ${ts}::text[]::timestamptz[], ${days}::text[]::date[], ${vs}::text[]::bytea[]
          ) as x(ts, day, v)`;
      }
    });
    result.instruments++;
    result.featureRows += s.ts.length - start;
    if (result.instruments % 50 === 0)
      log(`lab ${bar.words} features: ${result.instruments} of ${stocks.length} stocks`);
  }
  step('features');
  if (wanted || firstDay === NOTHING) return result;

  // Ranks over each hour's members, a year at a time.
  const ownKeys = columns.filter((c) => c.kind === 'own').map((c) => c.key);
  const rankIdx = LAB_RANKED.map((k) => ownKeys.indexOf(k));
  const periods = await sql<{ instrument_id: string; from_date: string; to_date: string | null }[]>`
    select instrument_id::text, from_date::text, to_date::text from lab.pattern_membership
     where group_id = ${LAB_GROUP} and instrument_id is not null`;
  const spans = new Map<string, { from: string; to: string | null }[]>();
  for (const p of periods) {
    const list = spans.get(p.instrument_id) ?? [];
    list.push({ from: p.from_date, to: p.to_date });
    spans.set(p.instrument_id, list);
  }
  const memberOn = (id: string, d: string) =>
    (spans.get(id) ?? []).some((x) => x.from <= d && (x.to === null || d < x.to));
  const [range] = await sql<{ a: string | null; b: string | null }[]>`
    select min(day)::text as a, max(day)::text as b
      from ${T('feature')} where version = ${LAB_LIBRARY_VERSION}`;
  // A month at a time: a year of 5-minute rows would not fit in memory. A refresh ranks again
  // only the months from its first changed day on. Each month is asked by `ts` too, a day wider
  // on both sides: that has the index, `day` has none, and by `day` alone every month read the
  // whole table (N978).
  const rankMonths = months(range?.a ?? null, range?.b ?? null).filter(
    ([, to]) => firstDay === null || to >= firstDay,
  );
  const rankFrom = rankMonths[0]?.[0] ?? null;
  if (firstDay === null)
    await sql`delete from ${T('feature_rank')} where version = ${LAB_LIBRARY_VERSION}`;
  else if (rankFrom)
    await sql`delete from ${T('feature_rank')} where version = ${LAB_LIBRARY_VERSION}
                and ts >= ${rankFrom}::date::timestamptz`;
  for (const [from, to] of rankMonths) {
    const rows = await sql<{ id: string; ts: string; day: string; v: Uint8Array }[]>`
      select instrument_id::text as id, ${sql.unsafe(TS_TEXT)} as ts, day::text as day, v
        from ${T('feature')}
       where version = ${LAB_LIBRARY_VERSION}
         and ts >= (${from}::date - 1)::timestamptz and ts < (${to}::date + 2)::timestamptz
         and day between ${from}::date and ${to}::date`;
    const byTs = new Map<string, { id: string; v: number[] }[]>();
    for (const r of rows) {
      if (!memberOn(r.id, r.day)) continue;
      const all = unpackRow(r.v);
      const list = byTs.get(r.ts) ?? [];
      list.push({ id: r.id, v: rankIdx.map((k) => all[k] as number) });
      byTs.set(r.ts, list);
    }
    const out: { id: string; ts: string; v: string }[] = [];
    for (const [ts, list] of byTs) {
      const perCol = rankIdx.map((_, k) => crossRanks(list.map((r) => r.v[k] as number)));
      list.forEach((r, j) =>
        out.push({ id: r.id, ts, v: packRow(perCol.map((c) => c[j] as number)) }),
      );
    }
    for (let k = 0; k < out.length; k += 5_000) {
      const part = out.slice(k, k + 5_000);
      await sql`
        insert into ${T('feature_rank')} (instrument_id, version, ts, v)
        select id, ${LAB_LIBRARY_VERSION}, ts, v from unnest(
          ${part.map((r) => r.id)}::uuid[], ${part.map((r) => r.ts)}::text[]::timestamptz[],
          ${part.map((r) => r.v)}::text[]::bytea[]
        ) as x(id, ts, v)`;
    }
    result.rankHours += byTs.size;
    if (to.endsWith('-12-31')) log(`lab ${bar.words} ranks: to ${to}, ${result.rankHours} bars`);
  }

  step('ranks');

  // Market context at each of SPY's hours: SPY and QQQ in hours, VIX as at yesterday's close.
  const bySymbol = new Map(all.map((t) => [t.symbol, t]));
  const spy = bySymbol.get('SPY');
  if (!spy || !held.has(spy.id)) return result;
  const spyHours = await loadHourly(sql, spy.id, bar);
  const series = new Map<string, HourlySeries>([['SPY', spyHours]]);
  const qqq = bySymbol.get('QQQ');
  if (qqq && held.has(qqq.id)) series.set('QQQ', await loadHourly(sql, qqq.id, bar));
  const marketCols: Float64Array[] = [];
  for (const m of LAB_MARKET) {
    if (LAB_HOURLY_DAILY_MARKET.includes(m.symbol)) {
      const t = bySymbol.get(m.symbol);
      const d = t ? await loadSeries(sql, t.id) : null;
      const out = new Float64Array(spyHours.ts.length).fill(NaN);
      if (d && d.days.length > 0) {
        const values = marketColumn(d, m.feature);
        const prior = priorDayIndex(spyHours.days, d.days);
        for (let i = 0; i < out.length; i++) {
          const j = prior[i] as number;
          if (j >= 0) out[i] = values[j] as number;
        }
      }
      marketCols.push(out);
      continue;
    }
    const s = series.get(m.symbol);
    marketCols.push(
      s
        ? alignAsOf(spyHours.ts, { days: s.ts, values: marketColumn(s, m.feature) })
        : new Float64Array(spyHours.ts.length).fill(NaN),
    );
  }
  await sql`delete from ${T('market')} where version = ${LAB_LIBRARY_VERSION}
              ${firstDay ? sql`and ts >= ${firstDay}::date::timestamptz` : sql``}`;
  let marketStart = 0;
  if (firstDay)
    while (marketStart < spyHours.days.length && (spyHours.days[marketStart] as string) < firstDay)
      marketStart++;
  for (let i = marketStart; i < spyHours.ts.length; i += 5_000) {
    const end = Math.min(spyHours.ts.length, i + 5_000);
    const ts = spyHours.ts.slice(i, end);
    const vs = ts.map((_, k) => packRow(marketCols.map((c) => c[i + k] as number)));
    await sql`
      insert into ${T('market')} (version, ts, v)
      select ${LAB_LIBRARY_VERSION}, ts, v from unnest(
        ${ts as string[]}::text[]::timestamptz[], ${vs}::text[]::bytea[]) as x(ts, v)`;
  }
  result.marketHours = spyHours.ts.length - marketStart;
  step('market');
  return result;
}
