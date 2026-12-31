/**
 * Nightly refresh of Pattern Lab's hourly, 5-minute and 1-minute discovery tables (N938).
 *
 * After each night's copy of the store's daily bars into lab.bar, and once the daily features of
 * that copy are in, each bar size is brought up to date:
 * - this year's stock-years are laid out again, so the new session's bars come in (and a stock
 *   that joined the members gets its year);
 * - an older stock-year is laid out again only when the print of its daily bars in lab.bar
 *   changed since it was built (a corrected close, a dividend that re-adjusted the history);
 * - the features are worked out again from the first day that can have changed, per stock, with
 *   enough bars before it for the longest window, so they equal a full rebuild; then the ranks
 *   and the market context from the earliest such day on.
 * A stock-year built before prints were kept (no print) takes today's print as its own without
 * being laid out again, unless a copy replaced one of its daily bars after it was built
 * (lab.bar_prior). Work cut off by a restart is picked up by the next pass: the stocks whose
 * features are still owed are kept in lab.intraday_refresh until they are written.
 */
import type postgres from 'postgres';
import type { StudioBarStore } from './backtest-store';
import {
  buildHourly,
  buildHourlyDerived,
  DAILY_PRINT,
  intradayDerivedSchema,
  intradaySchema,
  intradayTable,
  type HourlyBuildResult,
  type IntradayBar,
} from './lab-hourly';
import { inNightWindow, LAB_LIBRARY_VERSION } from '@tm/domain';
import { labNextDue, refreshLabNext } from './lab-next';

export const INTRADAY_REFRESH_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS lab.intraday_refresh (
     period text PRIMARY KEY,
     copy_version text,
     owed jsonb NOT NULL DEFAULT '{}'::jsonb,
     result jsonb,
     started_at timestamptz,
     done_at timestamptz
   )`,
];

export interface IntradayRefreshResult {
  bar: string;
  /** The newest copy into lab.bar (lab.bar_copy's id) when the refresh started. */
  copyVersion: string | null;
  year: number;
  /** Older stock-years laid out again because their daily bars changed. */
  changed: number;
  /** Older stock-years that took today's print as their own (built before prints were kept). */
  adopted: number;
  current: Pick<HourlyBuildResult, 'built' | 'skipped' | 'failed' | 'bars'>;
  older: Pick<HourlyBuildResult, 'built' | 'skipped' | 'failed' | 'bars'> | null;
  featureStocks: number;
  featureRows: number;
  rankHours: number;
  marketHours: number;
  /** How long each step took: the bars (older years and this one), then the derived tables (N978). */
  stepSeconds: { bars: number; features: number; ranks: number; market: number };
  seconds: number;
}

/** The earlier of two days to work the features out again from; null means all days (pure). */
export function earlierDay(a: string | null | undefined, b: string | null): string | null {
  if (a === undefined) return b;
  if (a === null || b === null) return null;
  return a < b ? a : b;
}

/** The newest copy of the store's daily bars into lab.bar (its id), or null before any. */
export async function newestCopy(sql: postgres.Sql): Promise<string | null> {
  const [row] = await sql<{ v: string | null }[]>`
    select max(id)::text as v from lab.bar_copy`.catch(() => [{ v: null }]);
  return row?.v ?? null;
}

/**
 * Whether the bar size is owed a refresh: a copy newer than its last finished refresh, or stocks
 * still owed features. The daily features must be in for the newest daily bar first.
 */
export async function refreshDue(
  sql: postgres.Sql,
  bar: Pick<IntradayBar, 'period'>,
): Promise<{ due: boolean; why: string; copy: string | null }> {
  for (const ddl of INTRADAY_REFRESH_SCHEMA) await sql.unsafe(ddl);
  const copy = await newestCopy(sql);
  const [state] = await sql<{ copy_version: string | null; owed: Record<string, unknown> }[]>`
    select copy_version, owed from lab.intraday_refresh where period = ${bar.period}`;
  const [held] = await sql<{ n: number }[]>`
    select count(*)::int as n from ${sql.unsafe(intradayTable(bar, 'bar_state'))}`.catch(() => [
    { n: 0 },
  ]);
  if (!held || held.n === 0) return { due: false, why: 'nothing built yet', copy };
  const [d] = await sql<{ bars: string | null; features: string | null }[]>`
    select (select max(day)::text from lab.bar where bar_size = '1d') as bars,
           (select max(day)::text from lab.feature
             where bar_size = '1d' and version = ${LAB_LIBRARY_VERSION}) as features`;
  if (!d?.bars || d.features !== d.bars)
    return { due: false, why: 'the daily features are not in for the newest day yet', copy };
  if (state && Object.keys(state.owed ?? {}).length > 0)
    return { due: true, why: 'features owed from a cut-off refresh', copy };
  if (copy === null) return { due: false, why: 'no copy of the store yet', copy };
  if (state?.copy_version === copy) return { due: false, why: `done for copy ${copy}`, copy };
  return { due: true, why: `copy ${copy} is new`, copy };
}

/** Brings one bar size up to date with lab.bar (see the module's note). */
export async function refreshIntraday(
  sql: postgres.Sql,
  store: StudioBarStore,
  bar: IntradayBar,
  options: { concurrency?: number; log?: (line: string) => void } = {},
): Promise<IntradayRefreshResult> {
  const started = Date.now();
  const log = options.log ?? (() => undefined);
  for (const ddl of [...intradaySchema(bar), ...intradayDerivedSchema(bar)]) await sql.unsafe(ddl);
  for (const ddl of INTRADAY_REFRESH_SCHEMA) await sql.unsafe(ddl);
  const state = sql.unsafe(intradayTable(bar, 'bar_state'));
  const copyVersion = await newestCopy(sql);
  const [last] = await sql<{ day: string | null }[]>`
    select max(day)::text as day from lab.bar where bar_size = '1d'`;
  const year = Number((last?.day ?? new Date().toISOString()).slice(0, 4));

  // Features still owed by a refresh that was cut off.
  const [prev] = await sql<{ owed: Record<string, string | null> }[]>`
    select owed from lab.intraday_refresh where period = ${bar.period}`;
  const owed = new Map<string, string | null>(Object.entries(prev?.owed ?? {}));
  const owe = (id: string, day: string | null) => owed.set(id, earlierDay(owed.get(id), day));

  // Older stock-years whose daily bars changed since they were built.
  const prints = await sql<
    { id: string; year: number; factors: string | null; p: string | null; moved: boolean }[]
  >`
    with p as (
      select instrument_id, extract(year from day)::int as year, ${sql.unsafe(DAILY_PRINT)} as p
        from lab.bar
       where bar_size = '1d' and day < ${`${year}-01-01`}::date
         and instrument_id in (select instrument_id from ${state})
       group by 1, 2)
    select s.instrument_id::text as id, s.year, s.factors, p.p,
           exists (select 1 from lab.bar_prior b
                    where b.instrument_id = s.instrument_id and b.bar_size = '1d'
                      and b.day between make_date(s.year, 1, 1) and make_date(s.year, 12, 31)
                      and b.replaced_at > s.built_at) as moved
      from ${state} s left join p using (instrument_id, year)
     where s.year < ${year} and s.note is null`;
  const changed = new Set<string>();
  const adopt: { id: string; year: number; p: string }[] = [];
  for (const r of prints) {
    if (r.p === null) continue;
    // Built before prints were kept: laid out again only if a copy replaced a daily bar since.
    if (r.factors === null && !r.moved) adopt.push({ id: r.id, year: r.year, p: r.p });
    else if (r.factors !== r.p) {
      changed.add(`${r.id}:${r.year}`);
      owe(r.id, `${r.year}-01-01`);
    }
  }
  for (const a of adopt)
    await sql`update ${state} set factors = ${a.p}
               where instrument_id = ${a.id}::uuid and year = ${a.year} and factors is null`;

  // This year's features from the last day written (a new session, and that day again).
  const lastFeature = new Map(
    (
      await sql<{ id: string; day: string }[]>`
        select instrument_id::text as id, max(day)::text as day
          from ${sql.unsafe(intradayTable(bar, 'feature'))}
         where version = ${LAB_LIBRARY_VERSION} group by 1`
    ).map((r) => [r.id, r.day]),
  );
  await saveOwed(sql, bar, owed);

  const pick = (r: HourlyBuildResult) => ({
    built: r.built,
    skipped: r.skipped,
    failed: r.failed,
    bars: r.bars,
  });
  let older: IntradayRefreshResult['older'] = null;
  if (changed.size > 0) {
    const years = [...changed].map((k) => Number(k.split(':')[1]));
    log(`lab ${bar.words} refresh: ${changed.size} older stock-years changed`);
    older = pick(
      await buildHourly(sql, store, {
        bar,
        only: changed,
        from: Math.min(...years),
        to: Math.max(...years),
        concurrency: options.concurrency ?? 2,
        log,
      }),
    );
  }
  const current = await buildHourly(sql, store, {
    bar,
    from: year,
    to: year,
    again: true,
    concurrency: options.concurrency ?? 2,
    log,
  });
  // Every stock with bars this year: from its last feature day, or all days if it has none.
  const thisYear = await sql<{ id: string }[]>`
    select instrument_id::text as id from ${state} where year = ${year} and bars > 0`;
  for (const r of thisYear) owe(r.id, lastFeature.get(r.id) ?? null);
  await saveOwed(sql, bar, owed);

  const barSeconds = Math.round((Date.now() - started) / 1000);
  log(`lab ${bar.words} refresh: features of ${owed.size} stocks`);
  const derived = await buildHourlyDerived(sql, { bar, since: owed, log });
  const result: IntradayRefreshResult = {
    bar: bar.period,
    copyVersion,
    year,
    changed: changed.size,
    adopted: adopt.length,
    current: pick(current),
    older,
    featureStocks: derived.instruments,
    featureRows: derived.featureRows,
    rankHours: derived.rankHours,
    marketHours: derived.marketHours,
    stepSeconds: { bars: barSeconds, ...derived.seconds },
    seconds: Math.round((Date.now() - started) / 1000),
  };
  await sql`
    insert into lab.intraday_refresh (period, copy_version, owed, result, started_at, done_at)
    values (${bar.period}, ${copyVersion}, '{}'::jsonb, ${JSON.stringify(result)}::text::jsonb,
            ${new Date(started).toISOString()}::timestamptz, now())
    on conflict (period) do update
       set copy_version = excluded.copy_version, owed = '{}'::jsonb, result = excluded.result,
           started_at = excluded.started_at, done_at = excluded.done_at`;
  return result;
}

/** Keeps the stocks still owed features; the copy counts as done only when they are written. */
export async function saveOwed(
  sql: postgres.Sql,
  bar: Pick<IntradayBar, 'period'>,
  owed: ReadonlyMap<string, string | null>,
): Promise<void> {
  // As text: the companion's connection is shared with drizzle, which hands objects to the wire
  // unserialised (N952).
  const json = JSON.stringify(Object.fromEntries(owed));
  await sql`
    insert into lab.intraday_refresh (period, copy_version, owed, started_at)
    values (${bar.period}, null, ${json}::text::jsonb, now())
    on conflict (period) do update set owed = excluded.owed, started_at = now()`;
}

/** A refresh not marked done within this long is taken as cut off (the companion stopped). */
export const REFRESH_CUT_OFF_MS = 8 * 3_600_000;

/**
 * Why a discovery run on these bars must wait, or null (N951): a refresh of them has begun and not
 * ended, so their tables hold old and new rows side by side. One cut off by a stop counts as
 * ended after REFRESH_CUT_OFF_MS; the next night's refresh finishes what it owes.
 */
export async function intradayRefreshing(
  sql: postgres.Sql,
  period: '1h' | '5m' | '1m',
): Promise<string | null> {
  const [exists] = await sql<{ t: boolean }[]>`
    select to_regclass('lab.intraday_refresh') is not null as t`;
  if (!exists?.t) return null;
  const [row] = await sql<{ n: number }[]>`
    select count(*)::int as n from lab.intraday_refresh
     where period = ${period} and started_at is not null
       and (done_at is null or done_at < started_at)
       and started_at > now() - make_interval(secs => ${REFRESH_CUT_OFF_MS / 1000})`;
  if ((row?.n ?? 0) === 0) return null;
  const words = { '1h': 'hourly', '5m': '5-minute', '1m': '1-minute' }[period];
  return `Waiting: the ${words} bars are being brought up to date tonight. It starts by itself when that is finished.`;
}

/** New York's hour and minute as minutes after midnight (pure). */
function nyClock(now: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return n('hour') * 60 + n('minute');
}

/** When a refresh may start, New York "HH:MM" (N949: the owner's night start and its end). */
export interface RefreshWindow {
  from: string;
  until: string;
}

export const DEFAULT_REFRESH_WINDOW: RefreshWindow = { from: '22:00', until: '05:00' };

/**
 * Whether a refresh may start now (pure): at night only, from the night's start (22:00 New York
 * unless the owner moved it) until its end (05:00), so that a long one is done before the
 * morning's outlook window, and never near an outlook window.
 */
export function mayStartRefresh(
  now: Date,
  blocked: (now: Date) => string | undefined,
  window: RefreshWindow = DEFAULT_REFRESH_WINDOW,
): string | null {
  const m = nyClock(now);
  const clock = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  if (!inNightWindow(clock, window.from, window.until))
    return `refreshes start between ${window.from} and ${window.until} New York`;
  return blocked(now) ?? null;
}

export interface IntradayRefreshJob {
  /** The market store, opened for each refresh and closed after it. */
  openStore: () => Promise<StudioBarStore>;
  /** Outlook windows (backtest-windows' claimBlocked). */
  blocked: (now: Date) => string | undefined;
  /** N949: the owner's window, read at each pass; without it 22:00 to 05:00. */
  window?: () => RefreshWindow;
  /** Whether a discovery run on these bars is working: their refresh then waits (N951). */
  runBusy?: (period: '1h' | '5m' | '1m') => boolean;
  /** Whether an event run is working: the "what happened next" tables then wait (N969). */
  eventBusy?: () => boolean;
  now?: () => Date;
  log?: (line: string) => void;
}

/**
 * The companion's nightly job (N938): each pass looks whether a bar size is owed a refresh and
 * starts the refreshes in the background, one bar size after another, so the other jobs (the
 * hello, discovery runs) never wait on them. A pass while they run only says so.
 */
export function intradayRefresher(
  sql: postgres.Sql,
  bars: Readonly<Record<'1h' | '5m' | '1m', IntradayBar>>,
  job: IntradayRefreshJob,
): () => Promise<Record<string, unknown>> {
  let running: Promise<void> | null = null;
  let last: Record<string, unknown> = {};
  return async () => {
    if (running) return { running: true, ...last };
    const now = (job.now ?? (() => new Date()))();
    const wait = mayStartRefresh(now, job.blocked, job.window?.());
    if (wait) return { waiting: wait, ...last };
    const owed: IntradayBar[] = [];
    const why: Record<string, string> = {};
    for (const p of ['1h', '5m', '1m'] as const) {
      const due = await refreshDue(sql, bars[p]);
      // Not under a discovery run that reads these tables: it stays due, so a later pass does it.
      if (due.due && job.runBusy?.(p)) why[p] = `${due.why}; waits for a discovery run`;
      else why[p] = due.why;
      if (due.due && !job.runBusy?.(p)) owed.push(bars[p]);
    }
    // N969: the "what happened next" tables follow the bars they are worked out from.
    const nextOwed = await labNextDue(sql).catch(() => []);
    if (owed.length === 0 && nextOwed.length === 0) return { due: why };
    running = (async () => {
      const store = await job.openStore();
      try {
        for (const bar of owed) {
          // Not into an outlook window: what is left waits for the next night's start.
          const stop = mayStartRefresh(
            (job.now ?? (() => new Date()))(),
            job.blocked,
            job.window?.(),
          );
          if (stop) {
            job.log?.(`lab ${bar.words} refresh: left for later, ${stop}`);
            break;
          }
          if (job.runBusy?.(bar.period)) {
            job.log?.(`lab ${bar.words} refresh: left for later, a discovery run reads these bars`);
            continue;
          }
          const r = await refreshIntraday(sql, store, bar, {
            concurrency: 2,
            ...(job.log ? { log: job.log } : {}),
          });
          last = {
            ...last,
            [bar.period]: { seconds: r.seconds, changed: r.changed, rows: r.featureRows },
          };
          job.log?.(`lab ${bar.words} refresh: ${JSON.stringify(r)}`);
        }
        for (const bar of await labNextDue(sql)) {
          const stop = mayStartRefresh(
            (job.now ?? (() => new Date()))(),
            job.blocked,
            job.window?.(),
          );
          if (stop) {
            job.log?.(`lab next ${bar}: left for later, ${stop}`);
            break;
          }
          if (job.eventBusy?.()) {
            job.log?.(`lab next ${bar}: left for later, an event run reads these rows`);
            break;
          }
          const r = await refreshLabNext(sql, bar, job.log ? { log: job.log } : {});
          last = { ...last, [`next${bar}`]: { seconds: r.seconds, rows: r.rows } };
          job.log?.(`lab next ${bar} refresh: ${JSON.stringify(r)}`);
        }
      } catch (error) {
        job.log?.(
          `lab intraday refresh failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        await store.close().catch(() => undefined);
        running = null;
      }
    })();
    return {
      started: [...owed.map((b) => b.period), ...nextOwed.map((b) => `next ${b}`)],
      due: why,
    };
  };
}
