import { readMlSummary } from './lab-summary';
import { createHash } from 'node:crypto';
import { MarketView } from '@tm/backtest';
import {
  addDays,
  alignAsOf,
  computeMetric,
  computeOwnFeatures,
  crossRanks,
  dailyBarProblems,
  isTradingDay,
  LAB_CHECK_DETAIL_MAX,
  LAB_LIBRARY_VERSION,
  LAB_MARKET,
  LAB_EVENT_ETFS,
  LAB_MARKET_SYMBOLS,
  ML_CONTEXT_SYMBOLS,
  ML_FEATURE_VERSION,
  LAB_OWN_FAMILIES,
  labColumns,
  marketColumn,
  nextTradingDay,
  nyClock,
  nyDate,
  regularSession,
  rowDifferences,
  sameFeature,
  sameBasis,
  sp500ChangesDue,
  tradingDays,
  type Bar,
  type BarRequest,
  type BarSeries,
  type LabBarSeries,
  type LabCheckResult,
  type LabColumn,
  type LabStatusPush,
} from '@tm/domain';
import Decimal from 'decimal.js';
import type postgres from 'postgres';
import { CompanionApiError, type CompanionClient } from './api';
import { windowAt } from './backtest-windows';
import {
  ensureContextSymbols,
  LAB_FORMER_SCHEMA,
  vetFormerMembers,
  withFormerMembers,
  type LabSymbolBars,
} from './lab-former';
import { LAB_LISTING_SCHEMA, realStart, vetListings } from './lab-listing';
import {
  computeMlFeatures,
  computeMlLabelRows,
  ensureMlColumns,
  LAB_ML_SCHEMA,
  membershipSignature,
  mlStoreCheck,
  mlStoreStatus,
  refreshMlInstruments,
  relabelMl,
} from './lab-ml';
import {
  copyCheck,
  LAB_COPY_SCHEMA,
  leaveEndedToStore,
  runCopy,
  undoneDays,
  type CopyMarks,
  type LabCopyJob,
  type LabCopySettings,
} from './lab-copy';
import { markSpinoffRebases, SPINOFF_NOTE, spinoffBreaks, spinoffScales } from './lab-spinoff';
import { pushOnce } from './ml';

/**
 * Pattern Lab's data lake and feature factory on the ML host (requirements
 * v0.1 §3–§4, N741, ADR 0205). One pass:
 *
 * 1. the universe: the S&P 500's point-in-time member periods the reference
 *    job already pulls (ADR 0112), former members included (D1);
 * 2. daily bars for every member that has a listing, and for SPY, QQQ and
 *    the VIX, adjusted and raw, asked of the cloud once and kept here; a
 *    re-based adjusted history (a new dividend or split) is downloaded again
 *    in full instead of appended to;
 * 3. the feature library's own features for every bar, computed once and
 *    stored; new bars append (F2), and a history downloaded again has all of
 *    its features worked out again (N839);
 * 4. cross-sectional ranks over each day's members and the market context;
 * 5. point-in-time checks on a sample;
 * 6. the status, pushed outbound when it changes (A2).
 *
 * Nothing here is in any trading path (A1): the cloud keeps the status it was
 * sent and never waits for the host.
 */

export const LAB_GROUP = 'sp500';

/**
 * Fourfold moves within ten sessions that were checked and are real (crashes, not a
 * wrong listing): the listings check names them but does not fail on them.
 */
export const LAB_REVIEWED_MOVES: readonly {
  symbol: string;
  from: string;
  to: string;
  why: string;
}[] = [
  { symbol: 'FRC', from: '2023-03-01', to: '2023-05-31', why: 'First Republic collapse' },
  { symbol: 'OKE', from: '2020-03-01', to: '2020-04-30', why: 'March 2020 crash' },
  { symbol: 'NCLH', from: '2020-03-01', to: '2020-04-30', why: 'March 2020 crash' },
  { symbol: 'APA', from: '2020-03-01', to: '2020-04-30', why: 'March 2020 crash' },
  { symbol: 'NBL', from: '2020-03-01', to: '2020-04-30', why: 'March 2020 crash' },
];
export const LAB_GROUP_LABEL = 'S&P 500';
/**
 * The groups whose members the lake prices (ML feature store v1, ADR 0210): the
 * S&P 500 and the Nasdaq-100. Discovery runs, ranks and the status universe stay
 * on LAB_GROUP.
 */
export const LAB_LAKE_GROUPS: readonly string[] = ['sp500', 'ndx'];
/** The data lake's first day: the price feed's history start (ADR 0112). */
export const LAB_FROM = '2016-01-04';
const BAR = '1d';
/** Bars overlapping what is stored, to catch a re-based adjusted history. */
const OVERLAP_DAYS = 10;
/** Instruments in one bars request (two series each: adjusted and raw). */
const BAR_BATCH = 25;
/** The status goes up when it changes, and at least this often. */
const STATUS_EVERY_MS = 6 * 3_600_000;

export const LAB_SCHEMA = [
  `CREATE SCHEMA IF NOT EXISTS lab`,
  `CREATE TABLE IF NOT EXISTS lab.bar (
     instrument_id uuid NOT NULL,
     bar_size text NOT NULL,
     day date NOT NULL,
     open double precision NOT NULL,
     high double precision NOT NULL,
     low double precision NOT NULL,
     close double precision NOT NULL,
     volume double precision NOT NULL,
     close_raw double precision,
     volume_raw double precision,
     PRIMARY KEY (instrument_id, bar_size, day)
   )`,
  `CREATE TABLE IF NOT EXISTS lab.bar_state (
     instrument_id uuid NOT NULL,
     bar_size text NOT NULL,
     status text NOT NULL,
     first_day date,
     last_day date,
     tried_for date,
     note text,
     updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (instrument_id, bar_size)
   )`,
  // The adjusted series' basis: split_only where the feed's dividend-adjusted
  // history is not positive (International Paper, 2026-12-17).
  `ALTER TABLE lab.bar_state ADD COLUMN IF NOT EXISTS adjustment text NOT NULL DEFAULT 'split_and_dividend'`,
  // The stored features were worked out from bars a dividend's re-basing has replaced since (N839).
  // They stay readable until the feature step replaces them, in this pass or a later one.
  `ALTER TABLE lab.bar_state ADD COLUMN IF NOT EXISTS features_stale boolean NOT NULL DEFAULT false`,
  // The first day whose stored bar was corrected after its features were worked out (N854): a bar
  // read soon after the close can hold part of the day's volume, and the next evening's read holds
  // it all. The feature step works that day and every later one out again, then clears this.
  `ALTER TABLE lab.bar_state ADD COLUMN IF NOT EXISTS features_from date`,
  // The first day of a real correction (a company, volume or other change, not a re-adjustment)
  // whose features are still to be worked out again (N949): a run started meanwhile leaves the
  // stock's days from it out. Cleared with features_from.
  `ALTER TABLE lab.bar_state ADD COLUMN IF NOT EXISTS changed_from date`,
  // The same for the ML feature store's rows (N856), which keep the row they replace.
  `ALTER TABLE lab.bar_state ADD COLUMN IF NOT EXISTS ml_from date`,
  // The last session whose bars were read once its volume was final (N857, barsFinalAt).
  `ALTER TABLE lab.bar_state ADD COLUMN IF NOT EXISTS settled_for date`,
  // What made a stored history be downloaded again, kept before the download replaces it (owner,
  // 2026-12-21): each overlap day's stored and fetched closes, adjusted and as traded. Only added
  // to, never changed; it holds vendor prices, so it stays on this computer.
  `CREATE TABLE IF NOT EXISTS lab.bar_rebase (
     id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     found_at timestamptz NOT NULL DEFAULT now(),
     instrument_id uuid NOT NULL,
     symbol text NOT NULL,
     bar_size text NOT NULL,
     reason text NOT NULL,
     day date NOT NULL,
     differs boolean NOT NULL,
     stored_close double precision NOT NULL,
     fetched_close double precision NOT NULL,
     ratio double precision,
     stored_raw double precision,
     fetched_raw double precision
   )`,
  `CREATE INDEX IF NOT EXISTS lab_bar_rebase_idx ON lab.bar_rebase (instrument_id, bar_size, found_at)`,
  // Each held bar a later read changed, before and after, and whether the held one had been read
  // once its day was final (N857): how early a day settles is read off here. Only added to; vendor
  // prices, so it stays on this computer.
  `CREATE TABLE IF NOT EXISTS lab.bar_correction (
     id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     found_at timestamptz NOT NULL DEFAULT now(),
     instrument_id uuid NOT NULL,
     bar_size text NOT NULL,
     day date NOT NULL,
     was_final boolean NOT NULL,
     before double precision[] NOT NULL,
     after double precision[] NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS lab_bar_correction_idx ON lab.bar_correction (bar_size, day)`,
  `CREATE TABLE IF NOT EXISTS lab.feature (
     instrument_id uuid NOT NULL,
     bar_size text NOT NULL,
     version integer NOT NULL,
     day date NOT NULL,
     v real[] NOT NULL,
     PRIMARY KEY (instrument_id, bar_size, version, day)
   )`,
  `CREATE INDEX IF NOT EXISTS lab_feature_day_idx ON lab.feature (bar_size, version, day)`,
  `CREATE TABLE IF NOT EXISTS lab.feature_rank (
     instrument_id uuid NOT NULL,
     bar_size text NOT NULL,
     version integer NOT NULL,
     day date NOT NULL,
     v real[] NOT NULL,
     PRIMARY KEY (bar_size, version, day, instrument_id)
   )`,
  // The members the stored ranks were worked out over: when vetted former
  // members join, every day is ranked again with them in.
  `CREATE TABLE IF NOT EXISTS lab.rank_state (
     bar_size text NOT NULL,
     version integer NOT NULL,
     members text NOT NULL,
     PRIMARY KEY (bar_size, version)
   )`,
  // The first day whose ranks or market context rest on values corrected since (N854).
  `ALTER TABLE lab.rank_state ADD COLUMN IF NOT EXISTS redo_from date`,
  `CREATE TABLE IF NOT EXISTS lab.market (
     bar_size text NOT NULL,
     version integer NOT NULL,
     day date NOT NULL,
     v real[] NOT NULL,
     PRIMARY KEY (bar_size, version, day)
   )`,
  // The library's columns as stored: a discovered pattern names them exactly (F3).
  `CREATE TABLE IF NOT EXISTS lab.column_manifest (
     version integer NOT NULL,
     idx integer NOT NULL,
     key text NOT NULL,
     kind text NOT NULL,
     family text NOT NULL,
     params jsonb NOT NULL,
     app jsonb,
     label text NOT NULL,
     PRIMARY KEY (version, idx)
   )`,
  `CREATE TABLE IF NOT EXISTS lab.check_run (
     id text PRIMARY KEY,
     label text NOT NULL,
     passed boolean NOT NULL,
     checked integer NOT NULL,
     detail text NOT NULL,
     ran_at timestamptz NOT NULL DEFAULT now()
   )`,
  ...LAB_LISTING_SCHEMA,
  ...LAB_FORMER_SCHEMA,
  ...LAB_ML_SCHEMA,
  ...LAB_COPY_SCHEMA,
];

export interface LabPassOptions {
  now?: () => Date;
  log?: (line: string) => void;
  /**
   * Batches of first (full-history) downloads in one pass, so a first download yields to the
   * other jobs. Batches that only add the newest days are not limited: after the close every
   * member's new day comes in one pass of a minute or two (the index outlook's evening
   * snapshot needs them by 16:31; reading 34).
   */
  maxBarBatches?: number;
  /** Instruments whose features are computed in one pass. */
  maxFeatureInstruments?: number;
  /** N949: the owner's time for the second read, "HH:MM" New York (default BARS_FINAL_CLOCK). */
  finalClock?: string;
  version: string;
  platform: string;
  /** Pick for samples; tests pass a fixed one. */
  random?: () => number;
  /** Alpaca bars by ticker, for former members the app has no listing for (N749). */
  symbolBars?: LabSymbolBars;
  /** Daily bars from the Mac Studio's market store (lab-copy.ts, N896); absent or off: none. */
  copy?: LabCopyJob;
  /** Pattern Lab's daily summary file (lab-summary.ts, ADR 0213), sent with the status. */
  mlSummaryFile?: string;
  /**
   * Work that must land before the status push (the Parquet build, its backup and the daily
   * summary), so the status carries its results in the same pass. `ready` is true once every
   * instrument's bars and ML rows have caught up. Returns extra fields for the pass result.
   */
  beforeStatus?: (ready: boolean) => Promise<Record<string, unknown>>;
}

export interface LabPassResult {
  barsFetched: number;
  rebased: number;
  /** The store version whose bars were copied in this pass (N896); absent when none was. */
  copiedVersion?: number;
  featureRows: number;
  /** ML feature store rows written this pass (ADR 0210). */
  mlFeatureRows: number;
  pendingMlFeatures: number;
  mlLabelRows: number;
  rankedDays: number;
  pendingBars: number;
  pendingFeatures: number;
  checksFailed: number;
  statusSent: boolean;
  /** Why the status push was refused, when it was; the pass carries on. */
  statusError: string | null;
  /** What `beforeStatus` returned. */
  extra?: Record<string, unknown>;
}

/** Fetches daily bars; the cloud answers through the admin's feeds. */
export type LabBars = (requests: readonly BarRequest[]) => Promise<(BarSeries | Error)[]>;

export interface Target {
  id: string;
  symbol: string;
  assetClass: string;
  market: boolean;
}

/** The last session whose close has passed: where bars should reach. */
export function expectedLastDay(now: Date): string {
  let d = nyDate(now);
  for (let i = 0; i < 20; i++) {
    const s = regularSession(d);
    if (s && Date.parse(s.close) <= now.getTime()) return d;
    d = addDays(d, -1);
  }
  return d;
}

/**
 * When a session's daily bars are read a second time (N857): 20:15 New York. After-hours trades
 * count in a daily bar's volume and Alpaca's extended session ends at 20:00, so an earlier read
 * holds part of the day. Corrections can still come overnight; the next evenings' reads, which ask
 * for the last ten days again, pick those up.
 */
export const BARS_FINAL_CLOCK = '20:15';

export function barsFinalAt(day: string, clock: string = BARS_FINAL_CLOCK): number {
  const close = regularSession(day)?.close;
  if (!close) return Number.POSITIVE_INFINITY;
  const minutes = (c: string) => Number(c.slice(0, 2)) * 60 + Number(c.slice(3, 5));
  // N949: the owner may set the read after midnight (2:00 AM): that is the next morning, not a
  // time before the close. Counted in minutes from the close, so a clock time the March change
  // skips can't be lost: the read is then due an hour later on the wall clock.
  let after = minutes(clock) - minutes(nyClock(close));
  if (after < 0) after += 24 * 60;
  return Date.parse(close) + after * 60_000;
}

export function sessionsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let d = isTradingDay(from) ? from : nextTradingDay(from);
  while (d <= to) {
    out.push(d);
    d = nextTradingDay(d);
  }
  return out;
}

const barDay = (b: Bar) => nyDate(new Date(Date.parse(b.end) - 1));
const num = (x: number | null | undefined) => (x === null || x === undefined ? NaN : x);
/**
 * A value as Postgres `real` stores it: rounded to single precision first, since
 * Postgres refuses a double that underflows a real (6e-46) instead of rounding it to 0;
 * past the real range (or not a number) it is unknown.
 */
export const real = (x: number): number | null => {
  const r = Math.fround(x);
  return Number.isFinite(r) ? r : null;
};
/** A Postgres array literal of numbers, NULL for unknown. */
const arrayText = (v: readonly (number | null)[]) =>
  `{${v.map((x) => (x === null ? 'NULL' : String(x))).join(',')}}`;

async function ensureManifest(sql: postgres.Sql, columns: readonly LabColumn[]): Promise<void> {
  const [have] = await sql<{ n: number }[]>`
    select count(*)::int as n from lab.column_manifest where version = ${LAB_LIBRARY_VERSION}`;
  if ((have?.n ?? 0) === columns.length) return;
  await sql`delete from lab.column_manifest where version = ${LAB_LIBRARY_VERSION}`;
  for (const [idx, c] of columns.entries())
    await sql`
      insert into lab.column_manifest (version, idx, key, kind, family, params, app, label)
      values (${LAB_LIBRARY_VERSION}, ${idx}, ${c.key}, ${c.kind}, ${c.family},
        ${JSON.stringify(c.params)}::text::jsonb,
        ${c.app ? JSON.stringify(c.app) : null}::text::jsonb, ${c.label})`;
}

/** Members with a listing whose periods reach the lake's range, plus the market symbols. */
export async function targets(sql: postgres.Sql): Promise<Target[]> {
  const members = await sql<{ id: string; symbol: string; asset_class: string }[]>`
    select distinct i.id::text, i.symbol, i.asset_class
      from lab.membership p join companion.instrument i on i.id = p.instrument_id
     where p.group_id = any(${LAB_LAKE_GROUPS}::text[])
       and (p.to_date is null or p.to_date > ${LAB_FROM})
     order by i.symbol`;
  const market = await sql<{ id: string; symbol: string; asset_class: string }[]>`
    select distinct on (symbol) id::text, symbol, asset_class from companion.instrument
     where symbol in ${sql([...LAB_MARKET_SYMBOLS])}
       and asset_class in ('stock', 'etf', 'index')
     order by symbol, synced_at`;
  // Context tickers read by ticker (sector ETFs, ADR 0210): market context, no membership.
  const context = await sql<{ id: string; symbol: string }[]>`
    select instrument_id::text as id, symbol from lab.context_symbol order by symbol`;
  // Former members read by ticker (N749): vetted ones join the lake like any other stock.
  const former = await sql<{ id: string; symbol: string }[]>`
    select instrument_id::text as id, symbol from lab.former_member
     where status = 'verified' order by symbol`;
  const out = new Map<string, Target>();
  for (const m of market)
    out.set(m.id, { id: m.id, symbol: m.symbol, assetClass: m.asset_class, market: true });
  for (const c of context)
    out.set(c.id, { id: c.id, symbol: c.symbol, assetClass: 'etf', market: true });
  for (const m of members)
    if (!out.has(m.id))
      out.set(m.id, { id: m.id, symbol: m.symbol, assetClass: m.asset_class, market: false });
  for (const f of former)
    if (!out.has(f.id))
      out.set(f.id, { id: f.id, symbol: f.symbol, assetClass: 'stock', market: false });
  return [...out.values()];
}

interface BarStateRow {
  instrument_id: string;
  status: string;
  last_day: string | null;
  tried_for: string | null;
  adjustment: 'split_and_dividend' | 'split_only';
  settled_for: string | null;
  /** A first download that came back empty, an hour or more ago: asked again (DOW, Dec 17). */
  retry: boolean;
}

const REBASED_NOTE = 'adjusted history re-based';
const NOT_POSITIVE_NOTE = 'dividend-adjusted prices not positive: split-adjusted only';

/** Any stored price at or below zero: such a history is no history (ranks, features, labels). */
function notPositive(bars: readonly Bar[]): boolean {
  return bars.some((b) => !(b.open.gt(0) && b.high.gt(0) && b.low.gt(0) && b.close.gt(0)));
}

/** Downloads what is missing, batch by batch. */
async function fetchBars(
  sql: postgres.Sql,
  bars: LabBars,
  all: readonly Target[],
  expected: string,
  now: Date,
  options: LabPassOptions,
  /** Whether replaced feature rows are kept (while the bars come from the store, N896). */
  keep: boolean,
): Promise<{ fetched: number; rebased: number; pending: number }> {
  // A stored dividend-adjusted history with a price at or below zero is
  // downloaded again, split-adjusted only.
  await sql`
    update lab.bar_state s set status = 'rebase', adjustment = 'split_only',
           note = ${NOT_POSITIVE_NOTE}, updated_at = now()
     where s.bar_size = ${BAR} and s.adjustment = 'split_and_dividend'
       and exists (select 1 from lab.bar b where b.instrument_id = s.instrument_id
                     and b.bar_size = ${BAR} and least(b.open, b.high, b.low, b.close) <= 0)`;
  // A stored history that still holds a spin-off the feed adjusted as a split
  // (lab-spinoff.ts) is downloaded again in full, which repairs it.
  await markSpinoffRebases(sql, BAR);
  const states = new Map(
    (
      await sql<BarStateRow[]>`
        select instrument_id::text, status, last_day::text, tried_for::text, adjustment,
               settled_for::text,
               (status = 'no_data' and last_day is null
                and updated_at < now() - interval '1 hour') as retry
          from lab.bar_state where bar_size = ${BAR}`
    ).map((r) => [r.instrument_id, r]),
  );
  // The day's volume is final: a read from now on settles it, and what was read before is read
  // again, clear of the outlook's windows, whose runs read these bars (N857).
  const final = now.getTime() >= barsFinalAt(expected, options.finalClock);
  const again = final && !windowAt(now);
  const need = all
    .map((t) => ({ t, s: states.get(t.id) }))
    .filter(
      ({ s }) =>
        !s ||
        s.status === 'rebase' ||
        s.retry ||
        ((s.last_day ?? '') < expected && s.tried_for !== expected) ||
        (again && s.tried_for === expected && s.settled_for !== expected),
    )
    // First downloads first, then the ones that only need new days.
    .sort((a, b) => Number(!!a.s?.last_day) - Number(!!b.s?.last_day));
  let fetched = 0;
  let rebased = 0;
  let batches = 0;
  let fullBatches = 0;
  for (let i = 0; i < need.length; i += BAR_BATCH) {
    const batch = need.slice(i, i + BAR_BATCH);
    const full = batch.some(({ s }) => !s?.last_day || s.status === 'rebase');
    if (full && fullBatches >= (options.maxBarBatches ?? 4)) break;
    if (full) fullBatches++;
    batches++;
    const plans = batch.map(({ t, s }) => ({
      t,
      from: s?.last_day && s.status !== 'rebase' ? addDays(s.last_day, -OVERLAP_DAYS) : LAB_FROM,
      full: !s?.last_day || s.status === 'rebase',
      adjustment: s?.adjustment ?? ('split_and_dividend' as const),
    }));
    const requests: BarRequest[] = plans.flatMap(({ t, from, adjustment: basis }) =>
      ([basis, 'none'] as const).map((adjustment) => ({
        instrumentId: t.id,
        symbol: t.symbol,
        assetClass: t.assetClass as BarRequest['assetClass'],
        interval: '1d' as const,
        from,
        to: expected,
        adjustment,
        session: 'regular' as const,
      })),
    );
    const answers = await bars(requests);
    for (const [k, plan] of plans.entries()) {
      const adjusted = answers[2 * k];
      const raw = answers[2 * k + 1];
      const out = await storeBars(sql, plan, adjusted, raw, expected, options.log, keep);
      if (final && out !== 'rebase')
        await sql`
          update lab.bar_state set settled_for = ${expected}::date
           where instrument_id = ${plan.t.id}::uuid and bar_size = ${BAR}`;
      if (out === 'rebase') rebased++;
      else fetched += out;
    }
    const second = batch.every(({ s }) => s?.tried_for === expected);
    options.log?.(
      `lab bars: batch ${batches}, ${batch.length} instruments${second ? `, ${expected} read again` : ''}`,
    );
  }
  // First downloads left for a later pass (the list is in order: first downloads come first).
  const pending = need.slice(batches * BAR_BATCH).filter(({ s }) => !s).length;
  return { fetched, rebased, pending };
}

async function setState(
  sql: postgres.Sql,
  id: string,
  status: string,
  expected: string,
  note: string | null,
): Promise<void> {
  await sql`
    insert into lab.bar_state (instrument_id, bar_size, status, first_day, last_day, tried_for, note, updated_at)
    select ${id}::uuid, ${BAR}, ${status}, min(day), max(day), ${expected}::date, ${note}, now()
      from lab.bar where instrument_id = ${id}::uuid and bar_size = ${BAR}
    on conflict (instrument_id, bar_size) do update set status = excluded.status,
      first_day = excluded.first_day, last_day = excluded.last_day,
      tried_for = excluded.tried_for, note = excluded.note, updated_at = now()`;
}

/**
 * Keeps why a history is about to be replaced: every day held here and in the fresh download, with
 * both closes and their ratio (fetched over stored). The log line carries no price. A failure here
 * is logged and never stops the history from being replaced: the outlook's outcome waits for every
 * member's bar (owner's review of PR 755).
 */
async function logRebase(
  sql: postgres.Sql,
  t: Target,
  reason: string,
  fetched: readonly { day: string; close: number; raw: number | null }[],
  log?: (line: string) => void,
): Promise<void> {
  try {
    await keepRebase(sql, t, reason, fetched, log);
  } catch (error) {
    // The database's own message can quote the row, so only its code or kind is logged.
    const kind =
      (error as { code?: string })?.code ?? (error instanceof Error ? error.name : 'unknown error');
    log?.(`lab bars: ${t.symbol} ${reason}; what triggered it was not kept (${kind})`);
  }
}

async function keepRebase(
  sql: postgres.Sql,
  t: Target,
  reason: string,
  fetched: readonly { day: string; close: number; raw: number | null }[],
  log?: (line: string) => void,
): Promise<void> {
  const from = fetched[0]?.day;
  if (!from) return;
  const held = new Map(
    (
      await sql<{ day: string; close: number; close_raw: number | null }[]>`
        select day::text, close, close_raw from lab.bar
         where instrument_id = ${t.id}::uuid and bar_size = ${BAR} and day >= ${from}`
    ).map((r) => [r.day, r]),
  );
  const rows = fetched.flatMap((f) => {
    const h = held.get(f.day);
    if (!h) return [];
    return [
      {
        instrument_id: t.id,
        symbol: t.symbol,
        bar_size: BAR,
        reason,
        day: f.day,
        differs: !sameBasis(new Map([[f.day, h.close]]), [f]),
        stored_close: h.close,
        fetched_close: f.close,
        ratio: h.close !== 0 ? f.close / h.close : null,
        stored_raw: h.close_raw,
        fetched_raw: f.raw,
      },
    ];
  });
  if (!rows.length) return;
  await sql`insert into lab.bar_rebase ${sql(rows)}`;
  const off = rows.filter((r) => r.differs);
  const ratios = off.flatMap((r) => (r.ratio === null ? [] : [r.ratio]));
  log?.(
    `lab bars: ${t.symbol} ${reason}; ${off.length} of ${rows.length} overlap days differ` +
      (ratios.length
        ? `, ${off[0]?.day} to ${off.at(-1)?.day}, fetched over stored ${Math.min(...ratios).toFixed(6)} to ${Math.max(...ratios).toFixed(6)}`
        : ''),
  );
}

async function storeBars(
  sql: postgres.Sql,
  plan: {
    t: Target;
    from: string;
    full: boolean;
    adjustment: 'split_and_dividend' | 'split_only';
  },
  adjusted: BarSeries | Error | undefined,
  raw: BarSeries | Error | undefined,
  expected: string,
  log?: (line: string) => void,
  keep = false,
): Promise<number | 'rebase'> {
  const id = plan.t.id;
  if (!adjusted || adjusted instanceof Error) {
    const note = adjusted instanceof Error ? adjusted.message.slice(0, 200) : 'no answer';
    await setState(sql, id, plan.full ? 'no_data' : 'ok', expected, note);
    return 0;
  }
  // Only sessions that have closed, one bar per day.
  const byDay = new Map<string, Bar>();
  for (const b of adjusted.bars) {
    const d = barDay(b);
    // A stock's zero-volume bar is no bar (lab-listing.ts rule 1); market context is kept.
    if (d <= expected && (plan.t.market || b.volume.gt(0))) byDay.set(d, b);
  }
  if (plan.full && !plan.t.market && byDay.size) {
    // Rule 2: bars before a long gap that ends as it joined are another company's.
    const [m] = await sql<{ first: string | null }[]>`
      select min(greatest(from_date, ${LAB_FROM}::date))::text as first from lab.membership
       where group_id = any(${LAB_LAKE_GROUPS}::text[]) and instrument_id = ${id}::uuid`;
    const start = realStart([...byDay.keys()].sort(), m?.first ?? null);
    if (start) for (const d of [...byDay.keys()]) if (d < start) byDay.delete(d);
  }
  const rawByDay = new Map<string, Bar>();
  if (raw && !(raw instanceof Error)) for (const b of raw.bars) rawByDay.set(barDay(b), b);
  const fresh = [...byDay].sort((a, b) => a[0].localeCompare(b[0]));
  // Spin-offs the feed adjusted as splits: earlier bars are scaled so the day reads flat.
  const breaks = spinoffBreaks(
    fresh.map(([day, b]) => ({
      day,
      close: b.close.toNumber(),
      closeRaw: rawByDay.get(day)?.close.toNumber() ?? null,
    })),
  );
  const scale = spinoffScales(fresh.length, breaks);
  const fetchedCloses = fresh.map(([day, b], i) => ({
    day,
    close: b.close.toNumber() * (scale.price[i] ?? 1),
    raw: rawByDay.get(day)?.close.toNumber() ?? null,
  }));
  if (notPositive(fresh.map(([, b]) => b))) {
    if (plan.adjustment === 'split_and_dividend') {
      // Next pass downloads the whole history again, split-adjusted only.
      await logRebase(sql, plan.t, NOT_POSITIVE_NOTE, fetchedCloses, log);
      await sql`
        insert into lab.bar_state (instrument_id, bar_size, status, tried_for, note, adjustment, updated_at)
        values (${id}::uuid, ${BAR}, 'rebase', null, ${NOT_POSITIVE_NOTE}, 'split_only', now())
        on conflict (instrument_id, bar_size) do update set status = 'rebase',
          adjustment = 'split_only', note = excluded.note, updated_at = now()`;
      return 'rebase';
    }
    await sql`delete from lab.bar where instrument_id = ${id}::uuid and bar_size = ${BAR}`;
    await setState(sql, id, 'no_data', expected, 'split-adjusted prices not positive');
    return 0;
  }
  if (!plan.full) {
    const stored = new Map(
      (
        await sql<{ day: string; close: number }[]>`
          select day::text, close from lab.bar
           where instrument_id = ${id}::uuid and bar_size = ${BAR} and day >= ${plan.from}`
      ).map((r) => [r.day, r.close]),
    );
    if (!sameBasis(stored, fetchedCloses)) {
      await logRebase(sql, plan.t, REBASED_NOTE, fetchedCloses, log);
      await sql`
        insert into lab.bar_state (instrument_id, bar_size, status, tried_for, note, updated_at)
        values (${id}::uuid, ${BAR}, 'rebase', null, ${REBASED_NOTE}, now())
        on conflict (instrument_id, bar_size) do update set status = 'rebase',
          note = excluded.note, updated_at = now()`;
      return 'rebase';
    }
  }
  if (fresh.length === 0) {
    await setState(sql, id, plan.full ? 'no_data' : 'ok', expected, plan.full ? 'no bars' : null);
    return 0;
  }
  await sql.begin(async (tx) => {
    if (plan.full) {
      // The download can also bring the last days' whole volume: ml_v1 rows made before it (N856).
      const from = await firstNewVolume(tx as unknown as postgres.Sql, id, rawByDay);
      if (from) await markMlFrom(tx as unknown as postgres.Sql, id, from);
      await tx`delete from lab.bar where instrument_id = ${id}::uuid and bar_size = ${BAR}`;
    }
    if (plan.full && (plan.adjustment === 'split_only' || breaks.length > 0)) {
      // A history on a new basis: its features are worked out again, and with them
      // every day's ranks.
      if (keep) await keepAllRows(tx as unknown as postgres.Sql, id);
      await tx`delete from lab.feature where instrument_id = ${id}::uuid and bar_size = ${BAR}`;
      await tx`delete from lab.ml_feature where instrument_id = ${id}::uuid`;
      await tx`delete from lab.ml_label where instrument_id = ${id}::uuid`;
      await tx`delete from lab.rank_state where bar_size = ${BAR}`;
    } else if (plan.full) {
      // A dividend's re-basing scales every earlier price by one factor, but the feed rounds the
      // scaled prices to the cent, so ratios between days move by about 1e-4: the library's
      // features are worked out again too (N839). ml_v1 rows and labels are not (ADR 0205), apart
      // from the last days' when their volume was still short (N856).
      await tx`
        update lab.bar_state set features_stale = exists (
                 select 1 from lab.feature where instrument_id = ${id}::uuid and bar_size = ${BAR})
         where instrument_id = ${id}::uuid and bar_size = ${BAR}`;
    }
    const rows = fresh.map(([day, b], i) => {
      const r = rawByDay.get(day);
      const p = scale.price[i] ?? 1;
      return {
        instrument_id: id,
        bar_size: BAR,
        day,
        open: b.open.toNumber() * p,
        high: b.high.toNumber() * p,
        low: b.low.toNumber() * p,
        close: b.close.toNumber() * p,
        volume: b.volume.toNumber() * (scale.volume[i] ?? 1),
        close_raw: r ? r.close.toNumber() : null,
        volume_raw: r ? r.volume.toNumber() : null,
      };
    });
    if (!plan.full) await markCorrected(tx as unknown as postgres.Sql, plan.t, rows);
    for (let i = 0; i < rows.length; i += 2_000)
      await tx`
        insert into lab.bar ${tx(rows.slice(i, i + 2_000))}
        on conflict (instrument_id, bar_size, day) do update set open = excluded.open,
          high = excluded.high, low = excluded.low, close = excluded.close,
          volume = excluded.volume, close_raw = excluded.close_raw, volume_raw = excluded.volume_raw`;
    if (plan.full) {
      // The way back from the store's bars (N896): what rested on them is worked out again.
      const undone = await undoneDays(tx as unknown as postgres.Sql, id);
      if (undone[0]) {
        await markMlFrom(tx as unknown as postgres.Sql, id, undone[0]);
        await relabelMl(tx as unknown as postgres.Sql, id, new Set(undone), loadSeries);
      }
    }
  });
  await setState(
    sql,
    id,
    'ok',
    expected,
    breaks.length ? `${SPINOFF_NOTE}: ${breaks.map((b) => b.day).join(', ')}` : null,
  );
  return fresh.length;
}

/**
 * An evening's read holds the last days again. Where it changes a stored bar, or adds a day before
 * the last one held, the features from that day on rest on the old bar: they are marked, and so are
 * the ranks and market context when a market symbol's bar changed or came later than its day (N854).
 */
async function markCorrected(
  tx: postgres.Sql,
  t: Target,
  rows: readonly {
    day: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }[],
): Promise<void> {
  const first = rows[0]?.day;
  if (!first) return;
  const held = new Map(
    (
      await tx<
        {
          day: string;
          open: number;
          high: number;
          low: number;
          close: number;
          volume: number;
        }[]
      >`
        select day::text, open, high, low, close, volume from lab.bar
         where instrument_id = ${t.id}::uuid and bar_size = ${BAR} and day >= ${first}`
    ).map((r) => [r.day, r]),
  );
  const changed = rows.filter((r) => {
    const h = held.get(r.day);
    return (
      !h ||
      h.open !== r.open ||
      h.high !== r.high ||
      h.low !== r.low ||
      h.close !== r.close ||
      h.volume !== r.volume
    );
  });
  // Rows are in day order, so the first one that differs is the earliest.
  const from = changed[0]?.day;
  if (!from) return;
  for (const r of changed) {
    const h = held.get(r.day);
    if (!h) continue;
    // Open, high, low, close, volume.
    await tx`
      insert into lab.bar_correction (instrument_id, bar_size, day, was_final, before, after)
      select ${t.id}::uuid, ${BAR}, ${r.day}::date, coalesce(s.settled_for >= ${r.day}::date, false),
             ${[h.open, h.high, h.low, h.close, h.volume]}::float8[],
             ${[r.open, r.high, r.low, r.close, r.volume]}::float8[]
        from lab.bar_state s where s.instrument_id = ${t.id}::uuid and s.bar_size = ${BAR}`;
  }
  await markMlFrom(tx, t.id, from);
  if (t.symbol === 'SPY') {
    // Every ml_v1 row reads SPY's closes (beta, idiosyncratic volatility).
    const close = rows.find((r) => held.get(r.day)?.close !== r.close)?.day;
    if (close) await markMlFrom(tx, null, close);
  }
  await tx`
    update lab.bar_state set features_from = least(features_from, ${from}::date),
           changed_from = least(changed_from, ${from}::date)
     where instrument_id = ${t.id}::uuid and bar_size = ${BAR}
       and exists (select 1 from lab.feature where instrument_id = ${t.id}::uuid
                      and bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION} and day >= ${from}::date)`;
  if (t.market) await redoRanksFrom(tx, from);
}

/**
 * ml_v1 rows from `from` on rest on a bar corrected since: worked out again, the rows before kept
 * in `lab.ml_feature_prior` (N856). Without an id, every instrument's.
 */
async function markMlFrom(tx: postgres.Sql, id: string | null, from: string): Promise<void> {
  await tx`
    update lab.bar_state s set ml_from = least(s.ml_from, ${from}::date)
     where s.bar_size = ${BAR} ${id ? tx`and s.instrument_id = ${id}::uuid` : tx``}
       and exists (select 1 from lab.ml_feature f where f.version = ${ML_FEATURE_VERSION}
                      and f.instrument_id = s.instrument_id and f.day >= ${from}::date)`;
}

/** Keeps every feature and label row of a stock before its history is replaced whole (N896). */
async function keepAllRows(tx: postgres.Sql, id: string): Promise<void> {
  const reason = 'history downloaded again on a new basis';
  await tx`
    insert into lab.feature_prior (instrument_id, bar_size, version, day, v)
    select instrument_id, bar_size, version, day, v from lab.feature
     where instrument_id = ${id}::uuid and bar_size = ${BAR}`;
  await tx`
    insert into lab.ml_feature_prior (version, instrument_id, day, revision, v, reason)
    select version, instrument_id, day, revision, v, ${reason} from lab.ml_feature
     where instrument_id = ${id}::uuid`;
  await tx`
    insert into lab.ml_label_prior (version, instrument_id, day, y_fwd_ret_5, y_fwd_ret_10,
      y_hit_up3_dn3_10, label_end_5, label_end_10, reason)
    select version, instrument_id, day, y_fwd_ret_5, y_fwd_ret_10, y_hit_up3_dn3_10, label_end_5,
           label_end_10, ${reason} from lab.ml_label where instrument_id = ${id}::uuid`;
}

/** Keeps a stock's feature rows from a day on that the new ones change or no longer have (N896). */
async function keepFeatures(
  tx: postgres.Sql,
  id: string,
  from: string | null,
  rows: readonly { day: string; v: (number | null)[] }[],
): Promise<void> {
  await tx`create temp table if not exists lab_feature_new (day date primary key, v real[] not null) on commit drop`;
  await tx`truncate lab_feature_new`;
  for (let i = 0; i < rows.length; i += 1_000) {
    const part = rows.slice(i, i + 1_000);
    await tx`
      insert into lab_feature_new (day, v) select day, v::real[] from unnest(
        ${part.map((r) => r.day)}::text[]::date[], ${part.map((r) => arrayText(r.v))}::text[]) as t(day, v)`;
  }
  await tx`
    insert into lab.feature_prior (instrument_id, bar_size, version, day, v)
    select f.instrument_id, f.bar_size, f.version, f.day, f.v
      from lab.feature f left join lab_feature_new n on n.day = f.day
     where f.instrument_id = ${id}::uuid and f.bar_size = ${BAR} and f.version = ${LAB_LIBRARY_VERSION}
       ${from ? tx`and f.day >= ${from}::date` : tx``} and f.v is distinct from n.v`;
}

/** The first of the last days held whose volume as traded the fresh download changes. */
async function firstNewVolume(
  tx: postgres.Sql,
  id: string,
  fresh: ReadonlyMap<string, Bar>,
): Promise<string | null> {
  const held = await tx<{ day: string; volume: number }[]>`
    select day::text, volume_raw as volume from lab.bar b
     where instrument_id = ${id}::uuid and bar_size = ${BAR} and volume_raw is not null
       and day >= (select max(day) from lab.bar
                    where instrument_id = ${id}::uuid and bar_size = ${BAR}) - ${OVERLAP_DAYS}::int
     order by day`;
  return (
    held.find((h) => {
      const now = fresh.get(h.day)?.volume.toNumber();
      return now !== undefined && now !== h.volume;
    })?.day ?? null
  );
}

/** Days ranked already whose values moved are ranked again from the first of them (N854). */
async function redoRanksFrom(tx: postgres.Sql, from: string): Promise<void> {
  await tx`
    update lab.rank_state set redo_from = least(redo_from, ${from}::date)
     where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION}
       and exists (select 1 from lab.market where bar_size = ${BAR}
                      and version = ${LAB_LIBRARY_VERSION} and day >= ${from}::date)`;
}

const COPY_MARKS: CopyMarks = {
  ml: markMlFrom,
  labels: (tx, id, days) => relabelMl(tx, id, days, loadSeries),
  ranks: redoRanksFrom,
};

/** One instrument's stored bars as a Lab series. */
export async function loadSeries(
  sql: postgres.Sql,
  id: string,
  through?: string,
): Promise<LabBarSeries> {
  const rows = await sql<
    {
      day: string;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      close_raw: number | null;
      volume_raw: number | null;
    }[]
  >`
    select day::text, open, high, low, close, volume, close_raw, volume_raw from lab.bar
     where instrument_id = ${id}::uuid and bar_size = ${BAR}
       ${through ? sql`and day <= ${through}` : sql``}
     order by day`;
  const f = (pick: (r: (typeof rows)[number]) => number) => Float64Array.from(rows, pick);
  return {
    days: rows.map((r) => r.day),
    open: f((r) => r.open),
    high: f((r) => r.high),
    low: f((r) => r.low),
    close: f((r) => r.close),
    volume: f((r) => r.volume),
    closeRaw: f((r) => num(r.close_raw)),
    volumeRaw: f((r) => num(r.volume_raw)),
  };
}

const OWN = () => labColumns().filter((c) => c.kind === 'own');

/**
 * Own features for instruments whose bars are ahead of their features, and all of them again
 * for an instrument whose history was downloaded again on a new basis (N839). A corrected bar's
 * day and the days after it are worked out again too (N854).
 */
async function computeFeatures(
  sql: postgres.Sql,
  options: LabPassOptions,
  keep: boolean,
): Promise<{ rows: number; pending: number }> {
  const behind = await sql<
    { id: string; after: string | null; stale: boolean; from: string | null }[]
  >`
    select s.instrument_id::text as id, f.last::text as after, s.features_stale as stale,
           s.features_from::text as "from"
      from lab.bar_state s
      left join lateral (
        select max(day) as last from lab.feature
         where instrument_id = s.instrument_id and bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION}
      ) f on true
     where s.bar_size = ${BAR} and s.last_day is not null
       and (s.features_stale or s.features_from is not null or f.last is null or f.last < s.last_day)
     order by s.instrument_id`;
  const limit = options.maxFeatureInstruments ?? 200;
  const columns = OWN();
  let rows = 0;
  for (const { id, after, stale, from } of behind.slice(0, limit)) {
    const series = await loadSeries(sql, id);
    const values = computeOwnFeatures(series, columns);
    const out: {
      instrument_id: string;
      bar_size: string;
      version: number;
      day: string;
      v: (number | null)[];
    }[] = [];
    series.days.forEach((day, i) => {
      if (!stale && after && day <= after && !(from && day >= from)) return;
      out.push({
        instrument_id: id,
        bar_size: BAR,
        version: LAB_LIBRARY_VERSION,
        day,
        v: values.map((col) => real(col[i] as number)),
      });
    });
    // One transaction: a discovery run reading meanwhile sees the old rows or the new ones.
    await sql.begin(async (tx) => {
      if (keep && (stale || from))
        await keepFeatures(tx as unknown as postgres.Sql, id, stale ? null : from, out);
      if (stale) {
        await tx`delete from lab.feature where instrument_id = ${id}::uuid and bar_size = ${BAR}`;
        await tx`
          update lab.bar_state set features_stale = false, features_from = null, changed_from = null
           where instrument_id = ${id}::uuid and bar_size = ${BAR}`;
        // Its features moved, so every day is ranked again.
        await tx`delete from lab.rank_state where bar_size = ${BAR}`;
      } else if (from) {
        await tx`
          delete from lab.feature where instrument_id = ${id}::uuid and bar_size = ${BAR}
             and version = ${LAB_LIBRARY_VERSION} and day >= ${from}::date`;
        await tx`
          update lab.bar_state set features_from = null, changed_from = null
           where instrument_id = ${id}::uuid and bar_size = ${BAR}`;
        await redoRanksFrom(tx as unknown as postgres.Sql, from);
      }
      for (let i = 0; i < out.length; i += 1_000) {
        const chunk = out.slice(i, i + 1_000);
        await tx`
          insert into lab.feature (instrument_id, bar_size, version, day, v)
          select id, ${BAR}, ${LAB_LIBRARY_VERSION}, day, v::real[] from unnest(
            ${chunk.map((r) => r.instrument_id)}::uuid[], ${chunk.map((r) => r.day)}::text[]::date[],
            ${chunk.map((r) => arrayText(r.v))}::text[]
          ) as t(id, day, v)
          on conflict do nothing`;
      }
    });
    rows += out.length;
  }
  return { rows, pending: Math.max(0, behind.length - limit) };
}

/**
 * The members ranks are worked out over now, as `lab.rank_state` keeps them. Ranks are over each
 * day's members, so names added later (vetted former members) mean every stored day is ranked
 * again, once they have all their bars and features.
 */
export async function rankMembers(sql: postgres.Sql): Promise<string> {
  const [sig] = await sql<{ members: string }[]>`
    select md5(coalesce(string_agg(instrument_id::text || ':' || coalesce(member_to::text, ''),
                                   ',' order by instrument_id), '')) as members
      from lab.former_member where status = 'verified'`;
  // Membership changes (a new import, a hand-kept change) re-rank every day too.
  return `${sig?.members ?? ''}:${await membershipSignature(sql, [LAB_GROUP], 'pattern_membership')}`;
}

/**
 * Cross-sectional ranks over each day's members, and the market context, for
 * the days every current member's features have reached.
 */
async function computeRanks(
  sql: postgres.Sql,
  all: readonly Target[],
  expected: string,
  settled: boolean,
): Promise<{ days: number; rankedTo: string | null; reranked: boolean }> {
  const members = await rankMembers(sql);
  const [state] = await sql<{ members: string; redo: string | null }[]>`
    select members, redo_from::text as redo from lab.rank_state where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION}`;
  const [last] = await sql<{ d: string | null }[]>`
    select max(day)::text as d from lab.market where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION}`;
  const reranked = !!last?.d && state?.members !== members;
  const keepState = (on: postgres.Sql) => on`
      insert into lab.rank_state (bar_size, version, members)
      values (${BAR}, ${LAB_LIBRARY_VERSION}, ${members})
      on conflict (bar_size, version) do update set members = excluded.members, redo_from = null`;
  if (reranked) {
    // Stored ranks stay until every day can be ranked again in the same pass, and are replaced in
    // one transaction: a discovery run reading meanwhile never finds a day without its ranks.
    if (!settled || !(await rankReadyTo(sql, expected)))
      return { days: 0, rankedTo: last.d, reranked: false };
    return await sql.begin(async (t) => {
      const tx = t as unknown as postgres.Sql;
      await tx`delete from lab.feature_rank where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION}`;
      await tx`delete from lab.market where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION}`;
      const again = await rankDays(tx, all, expected, null);
      if (again.rankedTo) await keepState(tx);
      return { ...again, reranked };
    });
  }
  if (state?.redo && last?.d && settled) {
    const readyTo = await rankReadyTo(sql, expected);
    if (readyTo && readyTo >= last.d) {
      // Corrected days (N854): theirs and any new day's ranks, replaced in one transaction.
      const before = addDays(state.redo, -1);
      const after = before < last.d ? before : last.d;
      const again = await sql.begin(async (t) => {
        const tx = t as unknown as postgres.Sql;
        await tx`delete from lab.feature_rank where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION} and day > ${after}::date`;
        await tx`delete from lab.market where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION} and day > ${after}::date`;
        const days = await rankDays(tx, all, expected, after);
        await keepState(tx);
        return days;
      });
      return { ...again, reranked: false };
    }
  }
  const ranked = await rankDays(sql, all, expected, last?.d ?? null);
  if (ranked.rankedTo && (!state || state.members !== members)) await keepState(sql);
  return { ...ranked, reranked };
}

/** The last day ranks can be worked out through, or null while anything is still coming. */
async function rankReadyTo(sql: postgres.Sql, expected: string): Promise<string | null> {
  // Ready through the last day every current member (and market symbol) has features for.
  // A member whose feed was asked for the last session and has nothing newer (a halted or
  // delisted listing the membership file still names) is left out, so one stale stock
  // never holds back the universe; it is simply not ranked on days it has no bar.
  const [ready] = await sql<{ d: string | null; missing: number }[]>`
    with current_members as (
      select distinct p.instrument_id from lab.pattern_membership p
       join lab.bar_state s on s.instrument_id = p.instrument_id and s.bar_size = ${BAR} and s.status = 'ok'
       where p.group_id = ${LAB_GROUP} and p.instrument_id is not null
         and p.from_date <= ${expected} and (p.to_date is null or p.to_date > ${expected})
         and not (s.last_day < ${expected}::date and s.tried_for = ${expected}::date)
    ), reach as (
      select c.instrument_id, (select max(day) from lab.feature f
         where f.instrument_id = c.instrument_id and f.bar_size = ${BAR}
           and f.version = ${LAB_LIBRARY_VERSION}) as last
        from current_members c
    )
    select min(last)::text as d, count(*) filter (where last is null)::int as missing from reach`;
  const pendingFirst = await sql<{ n: number }[]>`
    select count(*)::int as n from lab.bar_state where bar_size = ${BAR} and status = 'rebase'`;
  if (!ready?.d || (ready.missing ?? 0) > 0 || (pendingFirst[0]?.n ?? 0) > 0) return null;
  return ready.d < expected ? ready.d : expected;
}

async function rankDays(
  sql: postgres.Sql,
  all: readonly Target[],
  expected: string,
  after: string | null,
): Promise<{ days: number; rankedTo: string | null }> {
  const marketIds = all.filter((t) => t.market);
  const readyTo = await rankReadyTo(sql, expected);
  if (!readyTo) return { days: 0, rankedTo: after };
  if (after && after >= readyTo) return { days: 0, rankedTo: after };

  const columns = labColumns();
  const own = columns.filter((c) => c.kind === 'own');
  const ownIndex = new Map(own.map((c, i) => [c.key, i]));
  const rankIdx = columns
    .filter((c) => c.kind === 'rank')
    .map((c) => ownIndex.get(c.key.slice(6)) as number);

  // Market context from the market symbols' features and bars.
  const spy = marketIds.find((t) => t.symbol === 'SPY');
  if (!spy) return { days: 0, rankedTo: after };
  const spySeries = await loadSeries(sql, spy.id);
  const days = spySeries.days.filter((d) => (!after || d > after) && d <= readyTo);
  if (days.length === 0) return { days: 0, rankedTo: after };
  const marketCols: Float64Array[] = [];
  const bySymbol = new Map<string, LabBarSeries>();
  for (const t of marketIds) bySymbol.set(t.symbol, await loadSeries(sql, t.id));
  for (const m of LAB_MARKET) {
    const s = bySymbol.get(m.symbol);
    if (!s || s.days.length === 0) {
      marketCols.push(new Float64Array(days.length).fill(NaN));
      continue;
    }
    marketCols.push(alignAsOf(days, { days: s.days, values: marketColumn(s, m.feature) }));
  }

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
    (spans.get(id) ?? []).some((s) => s.from <= d && (s.to === null || d < s.to));

  // Day by day, a year at a time so a backfill never holds every row.
  let done = 0;
  for (let i = 0; i < days.length;) {
    const year = (days[i] as string).slice(0, 4);
    const chunk: string[] = [];
    while (i < days.length && (days[i] as string).startsWith(year)) chunk.push(days[i++] as string);
    const first = chunk[0] as string;
    const lastDay = chunk[chunk.length - 1] as string;
    const rows = await sql<{ id: string; day: string; v: (number | null)[] }[]>`
      select instrument_id::text as id, day::text,
        array[${sql.unsafe(rankIdx.map((k) => `v[${k + 1}]`).join(', '))}] as v
        from lab.feature
       where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION} and day between ${first} and ${lastDay}`;
    const byDay = new Map<string, { id: string; v: (number | null)[] }[]>();
    for (const r of rows) {
      if (!memberOn(r.id, r.day)) continue;
      const list = byDay.get(r.day) ?? [];
      list.push({ id: r.id, v: r.v });
      byDay.set(r.day, list);
    }
    const rankRows: { id: string; day: string; v: string }[] = [];
    for (const d of chunk) {
      const list = byDay.get(d) ?? [];
      const perCol = rankIdx.map((_, k) => crossRanks(list.map((r) => num(r.v[k]))));
      list.forEach((r, j) => {
        const v = perCol.map((col) => real(col[j] as number));
        rankRows.push({
          id: r.id,
          day: d,
          v: arrayText(v),
        });
      });
    }
    const write = async (tx: postgres.Sql) => {
      for (let k = 0; k < rankRows.length; k += 2_000) {
        const part = rankRows.slice(k, k + 2_000);
        await tx`
          insert into lab.feature_rank (instrument_id, bar_size, version, day, v)
          select id, ${BAR}, ${LAB_LIBRARY_VERSION}, day, v::real[] from unnest(
            ${part.map((r) => r.id)}::uuid[], ${part.map((r) => r.day)}::text[]::date[], ${part.map((r) => r.v)}::text[]
          ) as t(id, day, v)
          on conflict do nothing`;
      }
      const mrows = chunk.map((d) => {
        const at = days.indexOf(d);
        const v = marketCols.map((col) => real(col[at] as number));
        return { day: d, v: arrayText(v) };
      });
      await tx`
        insert into lab.market (bar_size, version, day, v)
        select ${BAR}, ${LAB_LIBRARY_VERSION}, day, v::real[] from unnest(
          ${mrows.map((r) => r.day)}::text[]::date[], ${mrows.map((r) => r.v)}::text[]) as t(day, v)
        on conflict do nothing`;
    };
    // Ranking every day again already runs in one transaction, which has no begin of its own.
    if ('begin' in sql) await sql.begin((tx) => write(tx as unknown as postgres.Sql));
    else await write(sql);
    done += chunk.length;
  }
  return { days: done, rankedTo: days[days.length - 1] ?? after };
}

/* ---------- Checks (D1) ---------- */

function pick<T>(list: readonly T[], n: number, random: () => number): T[] {
  const copy = [...list];
  const out: T[] = [];
  while (out.length < n && copy.length > 0)
    out.push(copy.splice(Math.floor(random() * copy.length), 1)[0] as T);
  return out;
}

function toBars(s: LabBarSeries): Bar[] {
  return s.days.map((d, i) => {
    const close = regularSession(d)?.close ?? `${d}T21:00:00.000Z`;
    return {
      start: `${d}T14:30:00.000Z`,
      end: close,
      open: new Decimal(s.open[i] as number),
      high: new Decimal(s.high[i] as number),
      low: new Decimal(s.low[i] as number),
      close: new Decimal(s.close[i] as number),
      volume: new Decimal(s.volume[i] as number),
    };
  });
}

async function runChecks(
  sql: postgres.Sql,
  expected: string,
  random: () => number,
): Promise<LabCheckResult[]> {
  const out: LabCheckResult[] = [];
  const own = OWN();
  const priced = await sql<{ id: string; symbol: string }[]>`
      select s.instrument_id::text as id, i.symbol from lab.bar_state s
        join companion.instrument i on i.id = s.instrument_id
       where s.bar_size = ${BAR} and s.last_day is not null`;
  if (priced.length === 0) return out;

  // 1. Nothing dated after the last closed session (bars, features, ranks).
  const [future] = await sql<{ bars: number; features: number; ranks: number }[]>`
    select (select count(*) from lab.bar where day > ${expected})::int as bars,
      (select count(*) from lab.feature where day > ${expected})::int as features,
      (select count(*) from lab.feature_rank where day > ${expected})::int as ranks`;
  const futureN = (future?.bars ?? 0) + (future?.features ?? 0) + (future?.ranks ?? 0);
  out.push({
    id: 'no_future_rows',
    label: 'Nothing dated after the last closed session',
    passed: futureN === 0,
    checked: 3,
    detail:
      futureN === 0
        ? `No bar, feature or rank is dated after ${expected}.`
        : `${futureN} rows are dated after ${expected}.`,
  });

  // 2. Bars are sessions, in order, and possible.
  const sample = pick(priced, 12, random);
  let bad = 0;
  const badNames: string[] = [];
  for (const p of sample) {
    const s = await loadSeries(sql, p.id);
    const probs = dailyBarProblems(s, expected);
    const n =
      probs.offSession.length +
      probs.disorder.length +
      probs.impossible.length +
      probs.future.length;
    if (n > 0 && p.symbol !== 'VIX') {
      bad += n;
      badNames.push(`${p.symbol} ${n}`);
    }
  }
  // Every stock, not only the sample: no price at or below zero.
  const nonPositive = await sql<{ symbol: string; n: number }[]>`
    select coalesce(i.symbol, f.symbol, b.instrument_id::text) as symbol, count(*)::int as n
      from lab.bar b
      left join companion.instrument i on i.id = b.instrument_id
      left join lab.former_member f on f.instrument_id = b.instrument_id
     where b.bar_size = ${BAR} and least(b.open, b.high, b.low, b.close) <= 0
     group by 1 order by 1`;
  for (const r of nonPositive) {
    bad += r.n;
    badNames.push(`${r.symbol} ${r.n} not positive`);
  }
  out.push({
    id: 'bar_sanity',
    label: 'Bars are NYSE sessions, in order, with possible prices',
    passed: bad === 0,
    checked: sample.length,
    detail:
      bad === 0
        ? `${sample.length} symbols' full histories checked: no off-session, repeated or impossible bars; no price at or below zero in any stock.`
        : `Problems found: ${badNames.slice(0, 8).join(', ')}.`,
  });

  // 3. No look-ahead: a stored row equals the row computed from bars cut at its day.
  const rows = await sql<{ id: string; day: string; v: (number | null)[] }[]>`
    select instrument_id::text as id, day::text, v from lab.feature
     where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION}
       and instrument_id = any(${sample.map((p) => p.id)}::uuid[])
     order by random() limit 16`;
  let diffs = 0;
  const diffNames: string[] = [];
  for (const r of rows) {
    const cut = await loadSeries(sql, r.id, r.day);
    const at = cut.days.length - 1;
    const recomputed = computeOwnFeatures(cut, own).map((col) => col[at] as number);
    const d = rowDifferences(
      r.v.map((x) => num(x)),
      recomputed,
      1e-5,
    );
    if (d.length > 0) {
      diffs++;
      diffNames.push(
        `${r.day}: ${d
          .slice(0, 3)
          .map((k) => own[k]?.key)
          .join(', ')}`,
      );
    }
  }
  out.push({
    id: 'no_look_ahead',
    label: 'No look-ahead: stored features equal features from bars cut at their day',
    passed: diffs === 0,
    checked: rows.length,
    detail:
      diffs === 0
        ? `${rows.length} stored rows recomputed from history cut at their own day: all equal.`
        : `${diffs} of ${rows.length} rows differ (${diffNames.slice(0, 3).join('; ')}).`,
  });

  // 4. Parity with the app's own measures (F4).
  const appCols = own.map((c, i) => ({ c, i })).filter(({ c }) => c.app);
  let compared = 0;
  let mismatched = 0;
  const parityNames: string[] = [];
  for (const p of pick(sample, 3, random)) {
    const s = await loadSeries(sql, p.id);
    if (s.days.length < 260) continue;
    const bars = toBars(s);
    const view = new MarketView(new Map([[`${p.id}|1d|split_and_dividend|regular`, bars]]));
    const stored = new Map(
      (
        await sql<{ day: string; v: (number | null)[] }[]>`
          select day::text, v from lab.feature where instrument_id = ${p.id}::uuid
             and bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION}
           order by random() limit 3`
      ).map((r) => [r.day, r.v]),
    );
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i] as Bar;
      view.advance(Date.parse(b.end));
      const v = stored.get(s.days[i] as string);
      if (!v) continue;
      for (const { c, i: k } of appCols) {
        if (!c.app) continue;
        const app = computeMetric(c.app, p.id, view);
        const want = app ? app.toNumber() : NaN;
        const got = num(v[k]);
        compared++;
        // N884: T3's feature tolerance, never stricter than the check's own 1e-5 before it.
        if (rowDifferences([want], [got], 1e-5).length > 0 && !sameFeature(want, got)) {
          mismatched++;
          parityNames.push(`${p.symbol} ${s.days[i]} ${c.key}`);
        }
      }
    }
  }
  out.push({
    id: 'app_parity',
    label: "Features equal the app's own measures",
    passed: mismatched === 0,
    checked: compared,
    detail:
      mismatched === 0
        ? `${compared} stored values compared with the app's own computation: all equal.`
        : `${mismatched} of ${compared} differ (${parityNames.slice(0, 3).join('; ')}).`,
  });

  // 5. Ranks only among that day's members.
  const rankRows = await sql<{ id: string; day: string; member: boolean }[]>`
    select r.instrument_id::text as id, r.day::text, exists (
      select 1 from lab.pattern_membership p where p.group_id = ${LAB_GROUP}
         and p.instrument_id = r.instrument_id and p.from_date <= r.day
         and (p.to_date is null or r.day < p.to_date)) as member
      from lab.feature_rank r order by random() limit 50`;
  const outsiders = rankRows.filter((r) => !r.member).length;
  out.push({
    id: 'members_as_of',
    label: "Cross-sectional ranks use only that day's members",
    passed: outsiders === 0,
    checked: rankRows.length,
    detail:
      rankRows.length === 0
        ? 'No ranks yet (they follow once every current member has its features).'
        : outsiders === 0
          ? `${rankRows.length} ranked rows checked: each stock was a member on its day.`
          : `${outsiders} of ${rankRows.length} ranked rows are for a stock that was not a member that day.`,
  });

  // 6. Survivorship: former members are in, and every period is accounted for. A former
  // member counts as priced only where its bars cover its time in the index (ten sessions'
  // slack, vetting rule 2); member-days without a bar are what the O315 bound must cover.
  const survivorship = async (group: string) => {
    const [sv] = await sql<
      {
        former: number;
        covered: number;
        partly: number;
        unresolved: number;
        no_data: number;
        days: number;
        priced_days: number;
      }[]
    >`
      with periods as (
        select symbol, instrument_id, greatest(from_date, ${LAB_FROM}::date) as a, to_date as b
          from lab.pattern_membership
         where group_id = ${group} and to_date is not null and to_date > ${LAB_FROM}),
      sess as (select distinct day from lab.market where bar_size = ${BAR}),
      per as (
        select p.symbol, p.instrument_id, count(*)::int as days,
               count(*) filter (where exists (select 1 from lab.bar x
                 where x.instrument_id = p.instrument_id and x.bar_size = ${BAR}
                   and x.day = s.day))::int as priced
          from periods p join sess s on s.day >= p.a and s.day < p.b
         group by p.symbol, p.instrument_id),
      former as (select distinct symbol, instrument_id from periods)
      select (select count(*) from former)::int as former,
        (select count(*) from per where days > 0 and priced >= days - 10)::int as covered,
        (select count(*) from per where priced > 0 and priced < days - 10)::int as partly,
        (select count(*) from former where instrument_id is null)::int as unresolved,
        (select count(*) from former f where exists (select 1 from lab.bar_state s
          where s.instrument_id = f.instrument_id and s.status = 'no_data'))::int as no_data,
        coalesce((select sum(days) from per), 0)::int as days,
        coalesce((select sum(priced) from per), 0)::int as priced_days`;
    return sv;
  };
  const groupNames: Record<string, string> = { sp500: 'S&P 500', ndx: 'Nasdaq-100' };
  const svs = await Promise.all(
    LAB_LAKE_GROUPS.map(async (g) => [g, await survivorship(g)] as const),
  );
  const share = (x: Awaited<ReturnType<typeof survivorship>>) =>
    x && x.days > 0 ? (100 * x.priced_days) / x.days : 100;
  out.push({
    id: 'survivorship',
    label: 'Former members are included, not just today’s list',
    passed: svs.every(
      ([, x]) => (x?.covered ?? 0) + (x?.partly ?? 0) > 0 || (x?.former ?? 0) === 0,
    ),
    checked: svs.reduce((n, [, x]) => n + (x?.former ?? 0), 0),
    detail:
      svs
        .map(
          ([g, x]) =>
            `${groupNames[g] ?? g}: ${x?.covered ?? 0} of ${x?.former ?? 0} stocks that left since ${LAB_FROM} are priced for their whole time in it and ${x?.partly ?? 0} for part of it; ${share(x).toFixed(1)}% of their member-days have prices; ${x?.unresolved ?? 0} unmatched, ${x?.no_data ?? 0} without bars.`,
        )
        .join(' ') + ' The missing member-days are counted in the O315 bound.',
  });

  // 6b. Listings are the companies that were in the index (lab-listing.ts): periods judged
  // another company's, and moves no stock makes in ten sessions (x4 or a quarter).
  const rejected = await sql<{ symbol: string; note: string | null }[]>`
    select l.symbol, l.note from lab.listing_check l
      join lab.pattern_membership p using (group_id, symbol, from_date)
     where l.group_id = any(${LAB_LAKE_GROUPS}::text[]) and l.status = 'rejected'
       and p.instrument_id is null order by l.symbol`;
  const jumps = await sql<{ symbol: string; day: string; ratio: number }[]>`
    with b as (
      select x.instrument_id, x.day, x.close,
             lag(x.close, 10) over (partition by x.instrument_id order by x.day) as before
        from lab.bar x where x.bar_size = ${BAR}),
    m as (
      select b.instrument_id, b.day, b.close / b.before as ratio from b
       where b.before > 0 and (b.close / b.before > 4 or b.close / b.before < 0.25)
         and exists (select 1 from lab.pattern_membership p where p.group_id = any(${LAB_LAKE_GROUPS}::text[])
                      and p.instrument_id = b.instrument_id and p.from_date <= b.day
                      and (p.to_date is null or b.day < p.to_date)))
    select distinct on (m.instrument_id) coalesce(i.symbol, f.symbol, m.instrument_id::text) as symbol,
           m.day::text, m.ratio
      from m left join companion.instrument i on i.id = m.instrument_id
      left join lab.former_member f on f.instrument_id = m.instrument_id
     order by m.instrument_id, m.day`;
  const reviewed = (j: { symbol: string; day: string }) =>
    LAB_REVIEWED_MOVES.some((r) => r.symbol === j.symbol && j.day >= r.from && j.day <= r.to);
  const newJumps = jumps.filter((j) => !reviewed(j));
  const knownJumps = jumps.filter(reviewed);
  out.push({
    id: 'listings_match',
    label: 'Each member is priced with its own company’s history',
    passed: newJumps.length === 0,
    checked: rejected.length + jumps.length,
    detail: [
      rejected.length
        ? `${rejected.length} membership periods are unpriced because the listing traded on under half of their sessions (likely a reused ticker): ${rejected
            .slice(0, 12)
            .map((r) => r.symbol)
            .join(', ')}.`
        : 'No membership period was judged another company’s listing.',
      newJumps.length
        ? `${newJumps.length} members moved more than fourfold within ten sessions while in the index, not yet reviewed: ${newJumps
            .slice(0, 12)
            .map((j) => `${j.symbol} (${j.day}, x${Number(j.ratio).toFixed(2)})`)
            .join(', ')}.`
        : 'No unreviewed fourfold move within ten sessions while in the index.',
      knownJumps.length
        ? `Reviewed as real moves: ${knownJumps.map((j) => j.symbol).join(', ')}.`
        : '',
    ]
      .filter(Boolean)
      .join(' '),
  });

  // 7. Ranks and market context reach the last session the bars reach; members whose bars
  // stopped early are named (they are left out of the days they have no bar).
  const [reach] = await sql<{ bars: string | null; ranked: string | null }[]>`
    select (select max(day)::text from lab.bar where bar_size = ${BAR}) as bars,
      (select max(day)::text from lab.market
        where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION}) as ranked`;
  const stale = await sql<{ symbol: string; last: string }[]>`
    select distinct i.symbol, s.last_day::text as last from lab.pattern_membership p
      join lab.bar_state s on s.instrument_id = p.instrument_id and s.bar_size = ${BAR}
      join companion.instrument i on i.id = p.instrument_id
     where p.group_id = ${LAB_GROUP} and p.from_date <= ${expected}
       and (p.to_date is null or p.to_date > ${expected})
       and s.last_day is not null and s.last_day < ${expected}::date
     order by 1 limit 10`;
  const staleText =
    stale.length === 0
      ? 'Every current member has a bar for the last session.'
      : `Current members whose bars stop early: ${stale.map((x) => `${x.symbol} (${x.last})`).join(', ')}.`;
  const ranksCurrent = !!reach?.bars && reach.ranked === reach.bars;
  out.push({
    id: 'ranks_current',
    label: 'Ranks reach the last session in the bars',
    passed: ranksCurrent,
    checked: 1,
    detail: `${
      ranksCurrent
        ? `Ranks and market context reach ${reach?.ranked}.`
        : `Ranks reach ${reach?.ranked ?? 'no day yet'}, bars reach ${reach?.bars ?? 'no day yet'}.`
    } ${staleText}`,
  });

  // The hand-kept S&P 500 changes after the imported file (N761): due again each quarterly
  // rebalance. Warns once a rebalance has taken effect with no check of the announcements since.
  const changes = sp500ChangesDue(nyDate(new Date()));
  out.push({
    // Letters and underscores only: the app's status format refuses digits in check ids.
    id: 'sp_changes_current',
    label: 'Hand-kept S&P 500 changes are up to date',
    passed: !changes.due,
    checked: 1,
    detail: changes.due
      ? `The ${changes.next} rebalance has taken effect, but SP500_CHANGES_AFTER_IMPORT was last checked ${changes.checked}: add the announced changes (packages/domain/src/market/membership.ts) and move SP500_CHANGES_CHECKED.`
      : `Checked ${changes.checked}; next due at the ${changes.next} rebalance.`,
  });

  // A detail that lists names can outgrow what the app accepts; trim it so the
  // status push is never refused for one long line.
  for (const c of out)
    if (c.detail.length > LAB_CHECK_DETAIL_MAX)
      c.detail = `${c.detail.slice(0, LAB_CHECK_DETAIL_MAX - 1).trimEnd()}…`;
  for (const c of out)
    await sql`
      insert into lab.check_run (id, label, passed, checked, detail, ran_at)
      values (${c.id}, ${c.label}, ${c.passed}, ${c.checked}, ${c.detail}, now())
      on conflict (id) do update set label = excluded.label, passed = excluded.passed,
        checked = excluded.checked, detail = excluded.detail, ran_at = now()`;
  return out;
}

/* ---------- Status ---------- */

export async function labStatus(
  sql: postgres.Sql,
  options: { now: Date; version: string; platform: string; checks: LabCheckResult[] },
): Promise<LabStatusPush> {
  const expected = expectedLastDay(options.now);
  const columns = labColumns();
  const [u] = await sql<{ periods: number; symbols: number; resolved: number; priced: number }[]>`
    with p as (select * from lab.pattern_membership
                where group_id = ${LAB_GROUP} and (to_date is null or to_date > ${LAB_FROM}))
    select count(*)::int as periods, count(distinct symbol)::int as symbols,
      count(distinct symbol) filter (where instrument_id is not null)::int as resolved,
      count(distinct symbol) filter (where exists (select 1 from lab.bar_state s
        where s.instrument_id = p.instrument_id and s.last_day is not null))::int as priced
      from p`;
  const [b] = await sql<
    { symbols: number; rows: number; first: string | null; last: string | null }[]
  >`
    select count(distinct instrument_id)::int as symbols, count(*)::int as rows,
      min(day)::text as first, max(day)::text as last from lab.bar where bar_size = ${BAR}`;
  const lastDay = b?.last ?? null;
  const [onLast] = await sql<{ members: number; priced: number; behind: number }[]>`
    with m as (select distinct instrument_id from lab.pattern_membership
                where group_id = ${LAB_GROUP} and instrument_id is not null
                  and from_date <= ${expected} and (to_date is null or to_date > ${expected}))
    select (select count(distinct symbol)::int from lab.pattern_membership
             where group_id = ${LAB_GROUP} and from_date <= ${expected}
               and (to_date is null or to_date > ${expected})) as members,
      count(*) filter (where exists (select 1 from lab.bar x where x.instrument_id = m.instrument_id
        and x.bar_size = ${BAR} and x.day = ${expected}))::int as priced,
      count(*) filter (where not exists (select 1 from lab.bar x where x.instrument_id = m.instrument_id
        and x.bar_size = ${BAR} and x.day = ${expected}))::int as behind
      from m`;
  const unpriced = await sql<{ symbol: string }[]>`
    select distinct p.symbol from lab.pattern_membership p
     where p.group_id = ${LAB_GROUP} and (p.to_date is null or p.to_date > ${LAB_FROM})
       and not exists (select 1 from lab.bar_state s
         where s.instrument_id = p.instrument_id and s.last_day is not null)
     order by p.symbol limit 60`;
  const [pend] = await sql<{ n: number }[]>`
    select count(distinct p.instrument_id)::int as n from lab.pattern_membership p
     where p.group_id = ${LAB_GROUP} and p.instrument_id is not null
       and (p.to_date is null or p.to_date > ${LAB_FROM})
       and not exists (select 1 from lab.bar_state s where s.instrument_id = p.instrument_id)`;
  const gaps = await membershipGaps(sql, expected);
  const [f] = await sql<{ rows: number; first: string | null; last: string | null }[]>`
    select count(*)::int as rows, min(day)::text as first, max(day)::text as last from lab.feature
     where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION}`;
  const [fp] = await sql<{ n: number }[]>`
    select count(*)::int as n from lab.bar_state s
     where s.bar_size = ${BAR} and s.last_day is not null and (s.features_stale or s.features_from is not null or coalesce((select max(day) from lab.feature x
       where x.instrument_id = s.instrument_id and x.bar_size = ${BAR}
         and x.version = ${LAB_LIBRARY_VERSION}), '1900-01-01') < s.last_day)`;
  const [rk] = await sql<{ d: string | null }[]>`
    select max(day)::text as d from lab.market where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION}`;
  const market = await sql<{ symbol: string; last: string | null }[]>`
    select i.symbol, max(b.day)::text as last from companion.instrument i
      left join lab.bar b on b.instrument_id = i.id and b.bar_size = ${BAR}
     where i.symbol in ${sql([...LAB_MARKET_SYMBOLS])}
     group by i.symbol order by i.symbol`;
  const [size] = await sql<{ n: string }[]>`select pg_database_size(current_database())::text as n`;
  const families = [
    ...LAB_OWN_FAMILIES.map((fam) => {
      const cols = columns.filter((c) => c.kind === 'own' && c.family === fam.id);
      return {
        id: fam.id,
        label: fam.label,
        kind: 'own' as const,
        columns: cols.length,
        app: cols.filter((c) => c.app).length,
      };
    }),
    {
      id: 'xrank',
      label: 'Ranked across the universe that day',
      kind: 'rank' as const,
      columns: columns.filter((c) => c.kind === 'rank').length,
      app: 0,
    },
    {
      id: 'mkt',
      label: 'Market context (SPY, QQQ, VIX)',
      kind: 'market' as const,
      columns: columns.filter((c) => c.kind === 'market').length,
      app: columns.filter((c) => c.kind === 'market' && c.app).length,
    },
  ];
  return {
    madeAt: options.now.toISOString(),
    host: {
      version: options.version.slice(0, 40),
      platform: options.platform.slice(0, 40),
      dataBytes: size ? Number(size.n) : null,
    },
    libraryVersion: LAB_LIBRARY_VERSION,
    universe: {
      id: LAB_GROUP,
      label: LAB_GROUP_LABEL,
      from: LAB_FROM,
      periods: u?.periods ?? 0,
      symbols: u?.symbols ?? 0,
      resolved: u?.resolved ?? 0,
      priced: u?.priced ?? 0,
      membersLastDay: onLast?.members ?? 0,
      pricedLastDay: onLast?.priced ?? 0,
      unpriced: unpriced.map((r) => r.symbol.slice(0, 40)),
    },
    bars: {
      barSize: '1d',
      symbols: b?.symbols ?? 0,
      rows: b?.rows ?? 0,
      firstDay: b?.first ?? null,
      lastDay,
      expectedLastDay: expected,
      behind: lastDay ? (onLast?.behind ?? 0) : 0,
      gaps,
      pending: pend?.n ?? 0,
    },
    features: {
      columns: columns.length,
      families,
      rows: f?.rows ?? 0,
      firstDay: f?.first ?? null,
      lastDay: f?.last ?? null,
      pending: fp?.n ?? 0,
      rankedTo: rk?.d ?? null,
    },
    market: market.map((m) => ({ symbol: m.symbol, lastDay: m.last })),
    checks: options.checks,
  };
}

/** Members missing session bars inside their membership (after their first bar), worst first. */
async function membershipGaps(
  sql: postgres.Sql,
  expected: string,
): Promise<LabStatusPush['bars']['gaps']> {
  const rows = await sql<{ symbol: string; first: string; last: string; have: number }[]>`
    with spans as (
      select p.symbol, p.instrument_id, greatest(p.from_date, s.first_day) as f,
             least(coalesce(p.to_date - 1, ${expected}::date), s.last_day) as t
        from lab.pattern_membership p
        join lab.bar_state s on s.instrument_id = p.instrument_id and s.bar_size = ${BAR}
       where p.group_id = ${LAB_GROUP} and s.first_day is not null
    ), counts as (
      select sp.symbol, sp.instrument_id, sp.f, sp.t,
        (select count(*) from lab.bar b where b.instrument_id = sp.instrument_id
           and b.bar_size = ${BAR} and b.day between sp.f and sp.t) as have
        from spans sp where sp.t >= sp.f
    )
    select symbol, f::text as first, t::text as last, have::int as have from counts`;
  const sessions = sessionsBetween(LAB_FROM, expected);
  /** Sessions on or before a day. */
  const upTo = (d: string) => {
    let lo = 0;
    let hi = sessions.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((sessions[mid] as string) <= d) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const out: LabStatusPush['bars']['gaps'] = [];
  for (const r of rows) {
    const missing = upTo(r.last) - upTo(addDays(r.first, -1)) - r.have;
    if (missing > 0) out.push({ symbol: r.symbol.slice(0, 40), missing, first: r.first });
  }
  return out.sort((a, b) => b.missing - a.missing || a.symbol.localeCompare(b.symbol)).slice(0, 20);
}

/** Pushes the status when it changed since the last push, or at least every six hours. */
async function pushStatus(
  sql: postgres.Sql,
  client: CompanionClient,
  status: LabStatusPush,
  now: Date,
): Promise<boolean> {
  // `v` changes when the app starts keeping a field it used to drop, so the host resends at
  // once instead of waiting for the next window (v2: mlSummary, N791).
  const content = { v: 2, ...status, madeAt: undefined };
  const hash = createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0, 16);
  const bucket = Math.floor(now.getTime() / STATUS_EVERY_MS);
  const key = `lab_status:${bucket}:${hash}`;
  const [sent] = await sql`select 1 from companion.pushed where client_key = ${key}`;
  if (sent) return false;
  await pushOnce(sql, client, 'lab_status', key, status);
  return true;
}

/** One Pattern Lab pass. */
export async function runLabPass(
  sql: postgres.Sql,
  bars: LabBars,
  client: CompanionClient | undefined,
  options: LabPassOptions,
): Promise<LabPassResult> {
  const now = (options.now ?? (() => new Date()))();
  const expected = expectedLastDay(now);
  await ensureManifest(sql, labColumns());
  let vetting = 0;
  if (options.symbolBars) {
    const vet = await vetFormerMembers(
      sql,
      options.symbolBars,
      LAB_FROM,
      expected,
      tradingDays(LAB_FROM, expected),
      3,
      LAB_LAKE_GROUPS,
    );
    vetting = vet.remaining;
    if (vet.vetted) options.log?.(`lab former members: ${vet.vetted} tickers checked`);
    bars = withFormerMembers(sql, bars, options.symbolBars);
  }
  const marketIds = (
    await sql<{ id: string }[]>`
      select id::text from companion.instrument
       where symbol in ${sql([...LAB_MARKET_SYMBOLS])} and asset_class in ('stock', 'etf', 'index')`
  )
    .map((r) => r.id)
    // Context tickers are read by ticker only, so only where the host can ask for that.
    // The event runs' ETFs (N968) join the sector and cross-asset ETFs, read the same way.
    .concat(
      options.symbolBars
        ? await ensureContextSymbols(sql, [...ML_CONTEXT_SYMBOLS, ...LAB_EVENT_ETFS])
        : [],
    );
  const before = await vetListings(sql, LAB_LAKE_GROUPS, LAB_FROM, expected, marketIds, BAR);
  if (before.cleaned.length || before.changed)
    options.log?.(
      `lab listings: ${before.cleaned.length} histories cleaned, ${before.changed} periods re-judged`,
    );
  const all = await targets(sql);
  const copying: LabCopySettings | null = options.copy ? await options.copy.settings() : null;
  const keep = copying?.on ?? false;
  if (keep) await leaveEndedToStore(sql, expected);
  const fetched = await fetchBars(sql, bars, all, expected, now, options, keep);
  // New first downloads are judged in the same pass.
  if (fetched.fetched) await vetListings(sql, LAB_LAKE_GROUPS, LAB_FROM, expected, marketIds, BAR);
  let copied: number | undefined;
  let copyError: string | null = null;
  if (options.copy && copying) {
    const market = new Set(all.filter((t) => t.market).map((t) => t.id));
    try {
      copied = (await runCopy(sql, options.copy, copying, now, market, COPY_MARKS, options.log))
        ?.version;
    } catch (error) {
      // The companion's own bars stand; the status says so until a copy goes through.
      copyError = error instanceof Error ? error.message : String(error);
      options.log?.(`lab bars from the store: not copied: ${copyError}`);
    }
  }
  const features = await computeFeatures(sql, options, keep);
  // The ML feature store's per-stock features (ADR 0210), beside the discovery library.
  await ensureMlColumns(sql);
  await refreshMlInstruments(sql, LAB_LAKE_GROUPS, LAB_MARKET_SYMBOLS);
  const ml = await computeMlFeatures(
    sql,
    (id) => loadSeries(sql, id),
    BAR,
    options.maxFeatureInstruments ?? 200,
  );
  // Label rows never change, so one that would end on a bar still to be settled waits (N857).
  const mlLabels = await computeMlLabelRows(
    sql,
    (id) => loadSeries(sql, id),
    BAR,
    options.maxFeatureInstruments ?? 200,
    { day: expected, before: sessionsBetween(addDays(expected, -10), expected).at(-2) as string },
  );
  if (ml.rows || ml.replaced || mlLabels.rows)
    options.log?.(
      `lab ml_v1: ${ml.rows} feature rows, ${ml.replaced} replaced after a corrected bar, ${mlLabels.rows} label rows, ${ml.pending + mlLabels.pending} instruments to go`,
    );
  const ranks = await computeRanks(
    sql,
    all,
    expected,
    vetting === 0 && fetched.pending === 0 && features.pending === 0,
  );
  if (ranks.reranked) options.log?.('lab ranks: every day ranked again');
  const checks = await runChecks(sql, expected, options.random ?? Math.random);
  const base = await labStatus(sql, {
    now,
    version: options.version,
    platform: options.platform,
    checks,
  });
  const extra = options.beforeStatus
    ? await options.beforeStatus(base.bars.pending === 0 && ml.pending + mlLabels.pending === 0)
    : undefined;
  // Read after beforeStatus, so a Parquet build or summary made this pass goes out now.
  const mlStore = await mlStoreStatus(sql);
  base.checks.push(mlStoreCheck(mlStore));
  const fromStore = copying ? await copyCheck(sql, copying, copyError) : null;
  if (fromStore) base.checks.push(fromStore);
  const mlSummary = options.mlSummaryFile ? await readMlSummary(options.mlSummaryFile) : null;
  const status = {
    ...base,
    mlStore,
    ...(mlSummary ? { mlSummary } : {}),
  };
  // A refused status push is logged, not thrown: the pass's own work (and the
  // Parquet export after it) must not wait on the app accepting the status.
  let statusSent = false;
  let statusError: string | null = null;
  if (client) {
    try {
      statusSent = await pushStatus(sql, client, status, now);
    } catch (error) {
      if (error instanceof CompanionApiError && error.code === 'not_producer') throw error;
      statusError = error instanceof Error ? error.message : String(error);
      options.log?.(`lab status push failed: ${statusError}`);
    }
  }
  return {
    barsFetched: fetched.fetched,
    rebased: fetched.rebased,
    ...(copied === undefined ? {} : { copiedVersion: copied }),
    featureRows: features.rows,
    mlFeatureRows: ml.rows,
    pendingMlFeatures: ml.pending + mlLabels.pending,
    mlLabelRows: mlLabels.rows,
    rankedDays: ranks.days,
    pendingBars: status.bars.pending,
    pendingFeatures: status.features.pending,
    checksFailed: checks.filter((c) => !c.passed).length,
    statusSent,
    statusError,
    ...(extra ? { extra } : {}),
  };
}
