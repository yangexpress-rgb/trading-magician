import type { LabSymbolBarsAnswer } from '@tm/db';
import {
  addDays,
  isTradingDay,
  MACRO_EVENTS,
  nextTradingDay,
  nyDate,
  OUTLOOK_LABELS,
  outlookCallPUp,
  OutlookOutcomePush,
  outlookScore,
  outlookSnapshotCounts,
  OutlookSnapshotPush,
  regularSession,
  type OutlookSnapshot,
} from '@tm/domain';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type postgres from 'postgres';
import type { CompanionClient } from './api';
import { expectedLastDay } from './lab';
import {
  fetchIndexQuoteCloses,
  fetchIndexSeries,
  indexSeriesMissing,
  type FetchText,
  type IndexQuotesRead,
} from './lab-index';
import { fetchAfterHoursDay, LAB_AFTERHOURS_SCHEMA } from './lab-afterhours';
import { refreshRecentReleases, type SecRead } from './lab-earnings';
import { fetchPremarketDay, LAB_PREMARKET_SCHEMA, PREMARKET_CUTOFF } from './lab-premarket';
import { fetchVx, recentVxContracts } from './lab-vx';
import { pushOnce } from './ml';
import { runProcess, TRAINER_DIR } from './python';

/**
 * The index outlook's daily record and live run on the ML host
 * (docs/ml/ml_index_outlook_spec_v1.md §4, §9, §10b; readings 11, 12, 24, 26, 28).
 *
 * The Python stage (`lab.outlook_live`) only computes. This file keeps what it
 * computed: one row per frozen snapshot with the full feature vector, the
 * version behind it, what each session did, the scores, every entry of the
 * owner's call and every missed snapshot with its reason. The record is
 * append-only: a trigger refuses any change or removal, so a later run can
 * never rewrite a past prediction or its score. It stays on this computer
 * (ADR 0210); only the snapshot's numbers and the derived returns are sent,
 * and the server's arrival time decides whether a snapshot counts.
 */

export const OUTLOOK_RECORD_TABLES = [
  'outlook_version',
  'outlook_snapshot',
  'outlook_arrival',
  'outlook_outcome',
  'outlook_score',
  'outlook_call',
  'outlook_missed',
  'outlook_reconcile',
] as const;

/** Record tables added after copies were first made: a copy without one restores it as empty. */
export const OUTLOOK_TABLES_ADDED_LATER: ReadonlySet<string> = new Set(['outlook_reconcile']);

export const LAB_OUTLOOK_SCHEMA = [
  `CREATE SCHEMA IF NOT EXISTS lab`,
  // The version log: each month's baselines (later models), as first used.
  `CREATE TABLE IF NOT EXISTS lab.outlook_version (
     version text PRIMARY KEY,
     code_version text NOT NULL,
     fit_through date NOT NULL,
     params jsonb NOT NULL,
     first_used timestamptz NOT NULL DEFAULT now()
   )`,
  // One frozen snapshot per session and kind: what was sent, and everything behind it.
  `CREATE TABLE IF NOT EXISTS lab.outlook_snapshot (
     day date NOT NULL,
     snapshot text NOT NULL CHECK (snapshot IN ('preclose', 'close', 'preopen')),
     frozen_at timestamptz NOT NULL,
     version text NOT NULL,
     code_version text NOT NULL,
     push jsonb NOT NULL,
     features jsonb NOT NULL,
     context jsonb NOT NULL,
     run jsonb NOT NULL,
     PRIMARY KEY (day, snapshot)
   )`,
  // A store made before the pre-close run (reading 62) allowed two kinds; changed once.
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_constraint
                     WHERE conrelid = 'lab.outlook_snapshot'::regclass
                       AND conname = 'outlook_snapshot_snapshot_check'
                       AND pg_get_constraintdef(oid) LIKE '%preclose%') THEN
       ALTER TABLE lab.outlook_snapshot
         DROP CONSTRAINT IF EXISTS outlook_snapshot_snapshot_check,
         ADD CONSTRAINT outlook_snapshot_snapshot_check
           CHECK (snapshot IN ('preclose', 'close', 'preopen'));
     END IF;
   END $$`,
  // When the server says a snapshot reached it, and which series that is in time for.
  `CREATE TABLE IF NOT EXISTS lab.outlook_arrival (
     day date NOT NULL,
     snapshot text NOT NULL,
     received_at timestamptz NOT NULL,
     counts jsonb NOT NULL,
     noted_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (day, snapshot)
   )`,
  // What a session did; a second row when the official close replaces the rebuilt one.
  `CREATE TABLE IF NOT EXISTS lab.outlook_outcome (
     day date NOT NULL,
     index_id text NOT NULL,
     rebuilt_close boolean NOT NULL,
     cc double precision NOT NULL,
     co double precision,
     oc double precision,
     detail jsonb NOT NULL,
     code_version text NOT NULL,
     recorded_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (day, index_id, rebuilt_close)
   )`,
  // Every frozen number and the owner's call against the outcome (spec §9).
  `CREATE TABLE IF NOT EXISTS lab.outlook_score (
     day date NOT NULL,
     index_id text NOT NULL,
     label text NOT NULL,
     snapshot text NOT NULL,
     source text NOT NULL,
     rebuilt_close boolean NOT NULL,
     p_up double precision NOT NULL,
     ret double precision NOT NULL,
     up boolean NOT NULL,
     hit boolean,
     brier double precision NOT NULL,
     log_loss double precision NOT NULL,
     scored_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (day, index_id, label, snapshot, source, rebuilt_close)
   )`,
  // Every entry of the owner's call, with the server's time (the last one before 09:30 is scored).
  `CREATE TABLE IF NOT EXISTS lab.outlook_call (
     day date NOT NULL,
     index_id text NOT NULL,
     entered_at timestamptz NOT NULL,
     direction text NOT NULL,
     confidence integer NOT NULL,
     reason text,
     synced_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (day, index_id, entered_at)
   )`,
  // A snapshot that was not frozen in time, and why (owner, 2026-12-18).
  `CREATE TABLE IF NOT EXISTS lab.outlook_missed (
     day date NOT NULL,
     snapshot text NOT NULL,
     noted_at timestamptz NOT NULL DEFAULT now(),
     reason text NOT NULL,
     PRIMARY KEY (day, snapshot, noted_at)
   )`,
  // The next-day reconciliation of a frozen snapshot's model input rows (owner's review of PR 726):
  // the columns that differ from the row rebuilt from the complete store, why, and each
  // candidate's change in probability; null result with the reason when there was nothing to do.
  `CREATE TABLE IF NOT EXISTS lab.outlook_reconcile (
     day date NOT NULL,
     snapshot text NOT NULL,
     reconciled_at timestamptz NOT NULL DEFAULT now(),
     result jsonb,
     reason text,
     columns_differ integer NOT NULL DEFAULT 0,
     champion_flags integer NOT NULL DEFAULT 0,
     PRIMARY KEY (day, snapshot)
   )`,
  `CREATE OR REPLACE FUNCTION lab.outlook_keep() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN
     RAISE EXCEPTION 'The index outlook record is append-only (lab.%)', TG_TABLE_NAME;
   END $$`,
  ...OUTLOOK_RECORD_TABLES.map(
    (t) =>
      `CREATE OR REPLACE TRIGGER outlook_keep BEFORE UPDATE OR DELETE ON lab.${t}
         FOR EACH ROW EXECUTE FUNCTION lab.outlook_keep()`,
  ),
];

export async function ensureOutlookSchema(sql: postgres.Sql): Promise<void> {
  for (const statement of LAB_OUTLOOK_SCHEMA) await sql.unsafe(statement);
}

// ---------------------------------------------------------------------------
// Which session a run is for

export function priorTradingDay(day: string): string {
  let d = addDays(day, -1);
  while (!isTradingDay(d)) d = addDays(d, -1);
  return d;
}

export interface OutlookSession {
  /** The session predicted or scored. */
  day: string;
  /** The session before it. */
  prior: string;
}

/** When the snapshots are due, New York time (spec §4; reading 62). The pre-close one is 12:50 on a half day. */
export const OUTLOOK_DUE: Record<OutlookSnapshot, string> = {
  preclose: '15:50',
  close: '21:30',
  preopen: '09:10',
};

/** The pre-close run starts this long before the session's close, to be in the app five minutes before it. */
export const PRECLOSE_BEFORE_CLOSE_MIN = 10;

/**
 * The session a snapshot made now is for. The close snapshot is for the
 * session after the last finished one; the pre-open snapshot is for today's
 * session and exists only on a trading day; the pre-close snapshot is made in
 * today's session for the next one.
 */
export function snapshotSession(kind: OutlookSnapshot, now: Date): OutlookSession | undefined {
  if (kind === 'close') {
    const prior = expectedLastDay(now);
    return { day: nextTradingDay(prior), prior };
  }
  const today = nyDate(now);
  if (!isTradingDay(today)) return undefined;
  return kind === 'preclose'
    ? { day: nextTradingDay(today), prior: today }
    : { day: today, prior: priorTradingDay(today) };
}

/** The last finished session: the one an outcome run scores. */
export function outcomeSession(now: Date): OutlookSession {
  const day = expectedLastDay(now);
  return { day, prior: priorTradingDay(day) };
}

const nyClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/**
 * Where a pre-open run's pre-market summaries end, New York time: 09:05 for a
 * run on time; a late run uses the 5-minute bars finished by its own start,
 * never past the 09:30 open (owner, 2026-12-18).
 */
export function premarketCutoff(day: string, now: Date): string {
  const open = regularSession(day)?.open;
  if (!open) return PREMARKET_CUTOFF;
  const minutesBeforeOpen = Math.ceil((Date.parse(open) - now.getTime()) / 300_000) * 5;
  // On time (09:10 to 09:15) the cut is the usual 09:05, as on every day of the history.
  if (minutesBeforeOpen >= 20) return PREMARKET_CUTOFF;
  const at = 9 * 60 + 30 - Math.max(0, minutesBeforeOpen);
  return `${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')}`;
}

/**
 * When a snapshot is due: 21:30 New York, twelve hours after the prior session's open (half
 * days too; owner, 2026-12-18), or 09:10, twenty minutes before the session's open, or ten
 * minutes before the prior session's close (15:50, 12:50 on a half day; reading 62).
 */
export function snapshotDueAt(kind: OutlookSnapshot, session: OutlookSession): Date | undefined {
  if (kind === 'preclose') {
    const close = regularSession(session.prior)?.close;
    return close ? new Date(Date.parse(close) - PRECLOSE_BEFORE_CLOSE_MIN * 60_000) : undefined;
  }
  const due = regularSession(kind === 'close' ? session.prior : session.day)?.open;
  return due ? new Date(Date.parse(due) + (kind === 'close' ? 720 : -20) * 60_000) : undefined;
}

/**
 * When a snapshot's period starts, after which it is missed: the session's open, or for the
 * overnight number of the pre-close run the prior session's close (reading 62).
 */
export function snapshotDeadline(kind: OutlookSnapshot, session: OutlookSession): number {
  const at =
    kind === 'preclose' ? regularSession(session.prior)?.close : regularSession(session.day)?.open;
  return at ? Date.parse(at) : Number.POSITIVE_INFINITY;
}

/** How a run stands against its due time: what the record says about a late run. */
export function runTiming(kind: OutlookSnapshot, session: OutlookSession, now: Date) {
  const open = regularSession(session.day)?.open;
  const dueAt = snapshotDueAt(kind, session)?.getTime() ?? now.getTime();
  // Half days: 12:50.
  const due = kind === 'preclose' ? nyClock.format(new Date(dueAt)) : OUTLOOK_DUE[kind];
  return {
    ranAt: now.toISOString(),
    ranAtNewYork: nyClock.format(now),
    due,
    lateMinutes: Math.max(0, Math.round((now.getTime() - dueAt) / 60_000)),
    afterOpen: open ? now.getTime() >= Date.parse(open) : false,
    // Pre-open only: where the pre-market summaries it read end.
    ...(kind === 'preopen' ? { premarketCutoff: premarketCutoff(session.day, now) } : {}),
  };
}

// ---------------------------------------------------------------------------
// The Python stage

export type StageResult =
  { ready: false; reason: string } | ({ ready: true; push: unknown } & Record<string, unknown>);

/** Runs `lab.outlook_live` (`lab.outlook_preclose` before the close) and hands back the file it wrote. */
export type OutlookStage = (
  stage: 'snapshot' | 'outcome' | 'reconcile',
  args: OutlookSession & { snapshot?: OutlookSnapshot; late?: boolean },
) => Promise<StageResult>;

/**
 * Minutes after the session's close from which an outcome may be recorded with members still
 * missing their bar, when they hold under 0.5% of the index's weight (owner, 2026-12-21):
 * 17:30 New York on a full day. Before it the outcome waits for every member.
 */
export const OUTCOME_LATE_AFTER_CLOSE_MIN = 90;

/** Whether an outcome run for `day` at `now` is past the late time. */
export function outcomeLate(day: string, now: Date): boolean {
  const close = regularSession(day)?.close;
  return !!close && now.getTime() >= Date.parse(close) + OUTCOME_LATE_AFTER_CLOSE_MIN * 60_000;
}

/**
 * The repo's FOMC, CPI and NFP days by kind, scheduled releases only (the feature build's
 * calendar columns); the unscheduled moves are listed apart and not read as features.
 */
export function eventsByKind(): Record<string, string[]> {
  const scheduled = MACRO_EVENTS.filter((e) => !e.note?.startsWith('unscheduled'));
  const byKind: Record<string, string[]> = {};
  for (const e of scheduled) (byKind[e.kind] ??= []).push(e.day);
  byKind.unscheduled = MACRO_EVENTS.filter((e) => !scheduled.includes(e)).map((e) => e.day);
  return byKind;
}

/** The real stage: the trainer's Python, reading this computer's store. */
export function pythonOutlookStage(o: {
  home: string;
  python: () => Promise<string>;
  storeUrl: string;
  log?: (line: string) => void;
  /** A trial run: versions are fitted in a scratch folder and nothing of it is kept. */
  trial?: boolean;
}): OutlookStage {
  return async (stage, a) => {
    const dir = join(o.home, 'lab', 'ml', 'outlook');
    await mkdir(join(dir, 'runs'), { recursive: true });
    // The repo's FOMC, CPI and NFP table, for the "event day" setup.
    const events = join(dir, 'events.json');
    await writeFile(events, JSON.stringify([...new Set(MACRO_EVENTS.map((e) => e.day))].sort()));
    // The same table by kind for the model's calendar columns, scheduled releases only, as the
    // feature build read it (an unscheduled move was not known at the prior close).
    const kinds = join(dir, 'events_by_kind.json');
    await writeFile(kinds, JSON.stringify(eventsByKind()));
    const scratch = o.trial ? await mkdtemp(join(tmpdir(), 'tm-outlook-')) : null;
    // A reconciliation keeps its own file: the snapshot's run file stays as it was written.
    const file = join(
      scratch ?? join(dir, 'runs'),
      `${a.day}-${a.snapshot ?? 'outcome'}${stage === 'reconcile' ? '-reconcile' : ''}.json`,
    );
    try {
      const session = ['--home', o.home, '--day', a.day, '--prior', a.prior];
      const run = await runProcess(
        await o.python(),
        a.snapshot === 'preclose'
          ? // Its own small stage: one stored fit and the VIX closes, nothing else (reading 62).
            ['-m', 'lab.outlook_preclose', 'live', ...session, '--out', file]
          : [
              '-m',
              'lab.outlook_live',
              stage,
              ...session,
              ...(a.snapshot ? ['--snapshot', a.snapshot] : []),
              ...(stage === 'outcome' && a.late ? ['--late'] : []),
              '--events',
              events,
              '--events-by-kind',
              kinds,
              '--out',
              file,
              ...(scratch ? ['--versions', scratch] : []),
            ],
        {
          cwd: TRAINER_DIR,
          env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: o.storeUrl },
          ...(o.log ? { log: o.log } : {}),
        },
      );
      // 3: something has not arrived yet; the file says what.
      if (run.code !== 0 && run.code !== 3)
        throw new Error(`The outlook stage stopped: ${run.tail.at(-1) ?? `exit ${run.code}`}`);
      return JSON.parse(await readFile(file, 'utf8')) as StageResult;
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true });
    }
  };
}

/** The closes the evening snapshot needs on the day itself: the two indexes and the VIX. */
export const OUTLOOK_QUOTE_SERIES = ['spx', 'ndx', 'vix'] as const;

/** The members' after-hours are read once the window ends: 20:00 New York, 630 minutes after the open. */
export const AFTERHOURS_READ_AFTER_OPEN_MIN = 630;
/**
 * The evening's SEC refresh counts once started from 21:25 New York (715 minutes after the open,
 * five before the 21:30 freeze): the features count the evening's releases out by 21:25, one cut
 * on both sides as the pre-open's 09:05 (outlook-model 4, reading 52).
 */
export const EVENING_REFRESH_AFTER_OPEN_MIN = 715;
/**
 * A run's read of a VIX futures file gives up after 10 seconds (owner's review of PR 736): it
 * comes after everything time-bound, and a slow Cboe answer only leaves the newest day for later.
 */
export const OUTLOOK_VX_TIMEOUT_MS = 10_000;

/**
 * Takes a session's closing values of SPX, NDX and the VIX from the app's quotes, for whichever
 * is not held (reading 29): the publishers post them hours later. The app is asked only on the
 * day itself. Every one still missing after the read is logged with its reason. The clock asks
 * from 31 minutes to four hours after the close (reading 59).
 */
export async function readClosingQuotes(
  sql: postgres.Sql,
  cloud: { ask: <T>(kind: 'index_quotes', request: unknown) => Promise<T> },
  day: string,
  now: Date,
  log?: (line: string) => void,
): Promise<void> {
  const missing = await indexSeriesMissing(sql, day, OUTLOOK_QUOTE_SERIES);
  if (!missing.length || nyDate(now) !== day) return;
  const taken = await fetchIndexQuoteCloses(
    sql,
    () => cloud.ask<IndexQuotesRead>('index_quotes', {}),
    log ? { log } : {},
  );
  const not = missing.flatMap((series) => {
    const read = taken.find((t) => t.series === series);
    if (!read) return [`${series}: no quote in the answer`];
    return read.status === 'not_taken' ? [`${series}: ${read.reason}`] : [];
  });
  if (not.length) log?.(`index outlook: closing quotes not taken: ${not.join('; ')}`);
}

/**
 * Brings in what a run reads before it starts: the publishers' daily files;
 * for the evening snapshot the prior close's after-hours bars and the members'
 * releases; for the pre-open snapshot and the outcome the session's own
 * pre-market and 09:30 bars. The VIX futures files come last on the two
 * snapshots (after the pre-market read on the pre-open, so they never move its
 * cut-off) and not at all on the outcome. A failure here is logged, not
 * thrown: the stage itself says what is missing.
 */
export interface PrepareOptions {
  /**
   * A dry run (`ml-outlook <evening|preopen> --dry-run`): reads again what is already held
   * (the evening's after-hours, the releases refreshed after the cut), to time every step.
   */
  again?: boolean;
  /** Told each step's name and seconds, failed or not. */
  step?: (what: string, seconds: number) => void;
  /** The owner's FRED key: the FRED series from the official service (`fetchIndexSeries`). */
  fredKey?: string;
}

export function outlookPrepare(
  sql: postgres.Sql,
  cloud: { ask: <T>(kind: 'lab_symbol_bars' | 'index_quotes', request: unknown) => Promise<T> },
  log?: (line: string) => void,
  /** The SEC reader (the owner's contact): the pre-open run refreshes the members' releases first. */
  sec?: SecRead,
  /** The publishers' files (Cboe, FRED) as text; tests give their own. */
  fetchText?: FetchText,
  options: PrepareOptions = {},
) {
  const attempt = async (what: string, run: () => Promise<unknown>) => {
    const started = performance.now();
    try {
      await run();
    } catch (error) {
      log?.(
        `index outlook: ${what} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      options.step?.(what, (performance.now() - started) / 1000);
    }
  };
  const readVx = (at: Date) =>
    attempt('reading the VIX futures settlements', async () => {
      const failed = (
        await fetchVx(sql, recentVxContracts(at), {
          timeoutMs: OUTLOOK_VX_TIMEOUT_MS,
          ...(fetchText ? { fetchText } : {}),
          ...(log ? { log } : {}),
        })
      )
        .filter((r) => r.error)
        .map((r) => `VX ${r.expiry}: ${r.error}`);
      if (failed.length) log?.(`index outlook: VIX futures not read: ${failed.join('; ')}`);
    });
  // A dry run reads again what is already held and stamps its refresh with the real time, so
  // the record never shows a refresh at a time it did not happen.
  const refresh = (sec: SecRead, now: Date, cut: Date) =>
    options.again
      ? refreshRecentReleases(sql, sec, new Date(), log ? { log } : {})
      : refreshRecentReleases(sql, sec, now, { doneAfter: cut, ...(log ? { log } : {}) });
  return async (kind: OutlookSnapshot | 'outcome', session: OutlookSession, now: Date) => {
    // The pre-close number reads VIX closes held since the day before: nothing is fetched for it.
    if (kind === 'preclose') return;
    await attempt('reading the index files', async () => {
      const results = await fetchIndexSeries(sql, {
        ...(fetchText ? { fetchText } : {}),
        ...(log ? { log } : {}),
        ...(options.fredKey ? { fredKey: options.fredKey } : {}),
      });
      const failed = results.filter((r) => r.error).map((r) => `${r.series}: ${r.error}`);
      if (failed.length) log?.(`index outlook: index files not read: ${failed.join('; ')}`);
    });
    if (kind === 'close') {
      // The clock has held them since the afternoon; this asks only for one still missing.
      await attempt(`reading ${session.prior}'s closing quotes`, () =>
        readClosingQuotes(sql, cloud, session.prior, now, log),
      );
      const open = regularSession(session.prior)?.open;
      // The releases first: the after-hours read confirms a large move by a release out by 21:25
      // (owner, 2026-12-19), as the history does.
      const cut = open
        ? new Date(Date.parse(open) + EVENING_REFRESH_AFTER_OPEN_MIN * 60_000)
        : undefined;
      if (sec && cut && now >= cut)
        await attempt(`refreshing the members' earnings releases`, () => refresh(sec, now, cut));
      const ahFrom = open
        ? new Date(Date.parse(open) + AFTERHOURS_READ_AFTER_OPEN_MIN * 60_000)
        : undefined;
      if (ahFrom && now >= ahFrom)
        await attempt(`reading ${session.prior}'s after-hours bars`, async () => {
          for (const statement of LAB_AFTERHOURS_SCHEMA) await sql.unsafe(statement);
          const [held] = await sql<{ n: number }[]>`
            select count(*)::int as n from lab.afterhours_day
             where day = ${session.prior}::date and with_bars > 0
               and fetched_at >= ${ahFrom.toISOString()}::timestamptz`;
          if ((held?.n ?? 0) > 0 && !options.again) return;
          const r = await fetchAfterHoursDay(
            sql,
            (request) => cloud.ask<LabSymbolBarsAnswer>('lab_symbol_bars', request),
            session.prior,
          );
          // Not read before 95% of the members' closes are in: the day stays not held, so the
          // evening's after-hours columns are missing (listed by the stage), never 0.
          log?.(
            r.reason
              ? `index outlook: ${session.prior}'s after-hours not read: ${r.reason}`
              : `index outlook: ${session.prior}: ${r.withBars}/${r.members} members traded after the close, ${r.closePrints} closing print(s) left out`,
          );
        });
      await readVx(now);
      return;
    }
    await attempt(`reading ${session.day}'s pre-market bars`, async () => {
      for (const statement of LAB_PREMARKET_SCHEMA) await sql.unsafe(statement);
      const cutoff = kind === 'preopen' ? premarketCutoff(session.day, now) : PREMARKET_CUTOFF;
      const r = await fetchPremarketDay(
        sql,
        (request) => cloud.ask<LabSymbolBarsAnswer>('lab_symbol_bars', request),
        session.day,
        cutoff,
      );
      log?.(
        `index outlook: ${session.day}: ${r.withBars}/${r.members} members traded before ${cutoff}`,
      );
    });
    if (kind === 'preopen' && sec) {
      // The pre-open models read every release out by 09:05 (reading 48): once per session, after it.
      const open = regularSession(session.day)?.open;
      const cut = open ? new Date(Date.parse(open) - 25 * 60_000) : undefined;
      if (cut && now >= cut)
        await attempt(`refreshing the members' earnings releases`, () => refresh(sec, now, cut));
    }
    if (kind === 'preopen') await readVx(now);
  };
}

export interface DryRunReport {
  kind: OutlookSnapshot;
  session: OutlookSession;
  /** When the live run starts: the snapshot's due time. */
  dueAt: string;
  /** Each preparation step, in order, with its seconds (real time). */
  steps: { what: string; seconds: number }[];
  prepareSeconds: number;
  stageSeconds: number;
  ready: boolean;
  reason?: string;
  /** Due time + preparation + stage: when the live run would have frozen the snapshot. */
  wouldFreezeAt: string;
  wouldFreezeAtNewYork: string;
  /** Pre-open only: the pre-market cut the run reads (set at its start, as on a live run). */
  premarketCutoff?: string;
}

/**
 * A dry run of one snapshot's preparation and computation (owner's review of PR 737): the
 * preparation runs as if it started at the snapshot's due time (the same time gates as the
 * live run), reads again what is already held, and the stage runs as a trial (nothing is
 * recorded or sent). It reports each step's seconds and when the snapshot would have frozen.
 */
export async function outlookDryRun(
  deps: {
    prepare: (options: PrepareOptions) => NonNullable<OutlookDeps['prepare']>;
    stage: OutlookStage;
  },
  kind: OutlookSnapshot,
  session: OutlookSession,
): Promise<DryRunReport> {
  const due = snapshotDueAt(kind, session);
  if (!due) throw new Error(`${session.day}: no session`);
  const steps: { what: string; seconds: number }[] = [];
  const prepare = deps.prepare({
    again: true,
    step: (what, seconds) => steps.push({ what, seconds }),
  });
  const t0 = performance.now();
  await prepare(kind, session, due);
  const t1 = performance.now();
  const result = await deps.stage('snapshot', { ...session, snapshot: kind });
  const t2 = performance.now();
  const frozen = new Date(due.getTime() + (t2 - t0));
  return {
    kind,
    session,
    dueAt: due.toISOString(),
    steps,
    prepareSeconds: (t1 - t0) / 1000,
    stageSeconds: (t2 - t1) / 1000,
    ready: result.ready,
    ...(result.ready ? {} : { reason: result.reason }),
    wouldFreezeAt: frozen.toISOString(),
    wouldFreezeAtNewYork: new Intl.DateTimeFormat('en-GB', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(frozen),
    ...(kind === 'preopen' ? { premarketCutoff: premarketCutoff(session.day, due) } : {}),
  };
}

export interface OutlookDeps {
  sql: postgres.Sql;
  client: Pick<CompanionClient, 'push'>;
  /** Asks the cloud for the owner's calls and the snapshots' arrival times. */
  ask: <T>(kind: 'index_outlook_calls', request: { from: string }) => Promise<T>;
  stage: OutlookStage;
  /** Brings the inputs up to date first (`outlookPrepare`); left out in tests. */
  prepare?: (
    kind: OutlookSnapshot | 'outcome',
    session: OutlookSession,
    now: Date,
  ) => Promise<void>;
  log?: (line: string) => void;
  now?: () => Date;
}

export type FreezeResult =
  | { status: 'frozen' | 'already'; day: string; pushed: boolean; note?: string }
  | { status: 'not_ready' | 'late' | 'no_session'; day?: string; reason: string };

/** Notes a snapshot that was not frozen in time. Every miss is kept, with its reason. */
export async function noteMissed(
  sql: postgres.Sql,
  day: string,
  snapshot: OutlookSnapshot,
  reason: string,
): Promise<void> {
  await ensureOutlookSchema(sql);
  await sql`
    insert into lab.outlook_missed (day, snapshot, reason) values (${day}, ${snapshot}, ${reason})`;
}

const snapshotKey = (day: string, kind: OutlookSnapshot) => `outlook:${day}:${kind}`;

/**
 * Freezes one snapshot: computes it, writes it to the record, then sends it.
 * A session's snapshot is frozen once; a second run sends the stored one again
 * (the same push, by its key) and changes nothing. A run at or after the
 * session's open is too late and is noted as missed; the pre-close one must
 * also be done before the prior session's close, when its period starts.
 */
export async function freezeSnapshot(
  deps: OutlookDeps,
  kind: OutlookSnapshot,
  options: {
    day?: string;
    /**
     * Set by the clock. True: the evening snapshot waits for both indexes' own closes (a quote
     * or the file) instead of taking the member rebuild. Either value: no stage run without the VIX.
     */
    waitForCloses?: boolean;
  } = {},
): Promise<FreezeResult> {
  const now = (deps.now ?? (() => new Date()))();
  const { sql } = deps;
  await ensureOutlookSchema(sql);
  const session = options.day
    ? { day: options.day, prior: priorTradingDay(options.day) }
    : snapshotSession(kind, now);
  if (!session) return { status: 'no_session', reason: 'No session today' };
  const { day } = session;
  if (!isTradingDay(day)) return { status: 'no_session', day, reason: `${day} has no session` };
  const [held] = await sql<{ push: unknown }[]>`
    select push from lab.outlook_snapshot where day = ${day} and snapshot = ${kind}`;
  if (held) {
    const pushed = await send(deps, 'index_outlook_snapshot', snapshotKey(day, kind), held.push);
    return { status: 'already', day, pushed };
  }
  const timing = runTiming(kind, session, now);
  const deadline = snapshotDeadline(kind, session);
  const missed = async (reason: string): Promise<FreezeResult> => {
    await noteMissed(sql, day, kind, reason);
    return { status: 'late', day, reason };
  };
  if (now.getTime() >= deadline)
    return missed(
      `The run started at ${timing.ranAtNewYork} New York time, at or after ${kind === 'preclose' ? `the close of ${session.prior}` : "the session's open"}`,
    );
  await deps.prepare?.(kind, session, now);
  if (options.waitForCloses !== undefined) {
    // The clock's runs: known before the stage starts. The VIX has no stand-in; with
    // waitForCloses the snapshot holds out for the indexes' own closes.
    const missing = await indexSeriesMissing(sql, session.prior, OUTLOOK_QUOTE_SERIES);
    if (missing.includes('vix'))
      return {
        status: 'not_ready',
        day,
        reason: `The VIX close for ${session.prior} has not arrived`,
      };
    if (options.waitForCloses && missing.length)
      return {
        status: 'not_ready',
        day,
        reason: `Waiting for the ${missing.map((m) => m.toUpperCase()).join(' and ')} close for ${session.prior}`,
      };
  }
  const result = await deps.stage('snapshot', { ...session, snapshot: kind });
  if (!result.ready) return { status: 'not_ready', day, reason: result.reason };
  if (kind === 'preclose') {
    const done = (deps.now ?? (() => new Date()))();
    if (done.getTime() >= deadline)
      return missed(
        `The run finished at ${nyClock.format(done)} New York time, at or after the close of ${session.prior}`,
      );
  }
  const push = OutlookSnapshotPush.parse(result.push);
  const version = result.version as {
    version: string;
    code_version: string;
    fit_through: string;
  };
  await sql.begin(async (tx) => {
    await tx`
      insert into lab.outlook_version (version, code_version, fit_through, params)
      values (${version.version}, ${version.code_version}, ${version.fit_through},
              ${JSON.stringify(result.version)}::text::jsonb)
      on conflict (version) do nothing`;
    await tx`
      insert into lab.outlook_snapshot
        (day, snapshot, frozen_at, version, code_version, push, features, context, run)
      values (${day}, ${kind}, ${push.frozenAt}, ${push.version}, ${push.codeVersion},
              ${JSON.stringify(push)}::text::jsonb,
              ${JSON.stringify(result.features ?? {})}::text::jsonb,
              ${JSON.stringify(result.context ?? {})}::text::jsonb,
              ${JSON.stringify(timing)}::text::jsonb)`;
  });
  const pushed = await send(deps, 'index_outlook_snapshot', snapshotKey(day, kind), push);
  return {
    status: 'frozen',
    day,
    pushed,
    ...(timing.lateMinutes > 0
      ? { note: `${timing.lateMinutes} min after ${timing.due}, with the data held then` }
      : {}),
  };
}

/** Sends a frozen item; a failure is logged and the next run sends it again. */
async function send(
  deps: OutlookDeps,
  kind: 'index_outlook_snapshot' | 'index_outlook_outcome',
  key: string,
  payload: unknown,
): Promise<boolean> {
  try {
    await pushOnce(deps.sql, deps.client as CompanionClient, kind, key, payload);
    return true;
  } catch (error) {
    deps.log?.(
      `index outlook: ${key} is frozen here but could not be sent: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

// ---------------------------------------------------------------------------
// Outcomes and scores

export type OutcomeResult =
  | { status: 'recorded' | 'already'; day: string; scores: number; pushed: boolean }
  | { status: 'not_ready'; day: string; reason: string };

/**
 * The next-day reconciliation (owner's review of PR 726): each of the session's frozen
 * snapshots that carried model numbers and has no reconciliation yet is rebuilt from the
 * complete store and diffed against its frozen input rows. Not ready (the publishers' prior
 * closes not in) leaves it for the next outcome run; a finished one is kept, never redone.
 */
export async function reconcileSnapshots(
  deps: Pick<OutlookDeps, 'sql' | 'stage' | 'log'>,
  session: OutlookSession,
): Promise<number> {
  const { sql } = deps;
  const due = await sql<{ snapshot: OutlookSnapshot }[]>`
    select s.snapshot from lab.outlook_snapshot s
     where s.day = ${session.day}
       and jsonb_typeof(s.features -> 'model' -> 'series') = 'object'
       and not exists (select 1 from lab.outlook_reconcile r where r.day = s.day and r.snapshot = s.snapshot)
     order by s.snapshot`;
  let done = 0;
  for (const { snapshot } of due) {
    const r = await deps.stage('reconcile', { ...session, snapshot });
    if (!r.ready) {
      deps.log?.(`index outlook: ${session.day} ${snapshot}: reconciliation waits: ${r.reason}`);
      continue;
    }
    const result = (r.result ?? null) as {
      columns_differ?: number;
      champion_flags?: number;
    } | null;
    await sql`
      insert into lab.outlook_reconcile (day, snapshot, result, reason, columns_differ, champion_flags)
      values (${session.day}, ${snapshot}, ${result === null ? null : JSON.stringify(result)}::text::jsonb,
              ${(r.reason as string | null) ?? null}, ${result?.columns_differ ?? 0}, ${result?.champion_flags ?? 0})
      on conflict do nothing`;
    done++;
    if (result?.champion_flags)
      deps.log?.(
        `index outlook: ${session.day} ${snapshot}: a champion's probability moved over 2 points once the data was complete`,
      );
  }
  return done;
}

/** The month's reconciliation in one line, for the monthly note. */
export async function reconcileMonth(sql: postgres.Sql, month: string): Promise<string> {
  await ensureOutlookSchema(sql);
  const rows = await sql<
    {
      day: string;
      snapshot: string;
      result: {
        series?: Record<string, { columns?: { reason: string }[]; flagged?: boolean }>;
      } | null;
      reason: string | null;
    }[]
  >`select day::text, snapshot, result, reason from lab.outlook_reconcile
     where to_char(day, 'YYYY-MM') = ${month} order by day, snapshot`;
  const done = rows.filter((r) => r.result);
  const why = new Map<string, number>();
  let withDiff = 0;
  const flagged: string[] = [];
  for (const r of done) {
    const series = Object.values(r.result?.series ?? {});
    const cols = series.flatMap((s) => s.columns ?? []);
    if (cols.length) withDiff++;
    for (const c of cols) why.set(c.reason, (why.get(c.reason) ?? 0) + 1);
    if (series.some((s) => s.flagged)) flagged.push(`${r.day} ${r.snapshot}`);
  }
  const reasons = [...why].map(([k, n]) => `${n} ${k}`).join(', ');
  return (
    `Reconciled ${done.length} snapshot(s) in ${month}: ${withDiff} with input columns that changed` +
    (reasons ? ` (${reasons})` : '') +
    `; champion moved over 2 points on ${flagged.length}${flagged.length ? ` (${flagged.join(', ')})` : ''}` +
    (rows.length > done.length ? `; ${rows.length - done.length} with nothing to reconcile` : '') +
    '.'
  );
}

/**
 * Records what a finished session did and scores every frozen number of that
 * session against it. An outcome from the rebuilt close is kept; when the
 * official close arrives a second run adds the official one beside it.
 */
export async function recordOutcome(
  deps: OutlookDeps,
  options: { day?: string } = {},
): Promise<OutcomeResult> {
  const now = (deps.now ?? (() => new Date()))();
  const { sql } = deps;
  await ensureOutlookSchema(sql);
  const session = options.day
    ? { day: options.day, prior: priorTradingDay(options.day) }
    : outcomeSession(now);
  const { day } = session;
  await deps.prepare?.('outcome', session, now);
  // Every member's bar first; light ones may be left out only from the late time (owner, 2026-12-21).
  const result = await deps.stage('outcome', { ...session, late: outcomeLate(day, now) });
  if (!result.ready) return { status: 'not_ready', day, reason: result.reason };
  const push = OutlookOutcomePush.parse(result.push);
  const detail = (result.detail ?? {}) as Record<string, unknown>;
  let added = 0;
  for (const o of push.outcomes) {
    const rows = await sql`
      insert into lab.outlook_outcome (day, index_id, rebuilt_close, cc, co, oc, detail, code_version)
      values (${day}, ${o.index}, ${o.rebuiltClose}, ${o.cc}, ${o.co}, ${o.oc},
              ${JSON.stringify(detail[o.index] ?? {})}::text::jsonb, ${push.codeVersion})
      on conflict do nothing returning 1`;
    added += rows.length;
  }
  await syncOutlookServer(deps, session.prior).catch((error: unknown) =>
    deps.log?.(
      `index outlook: the owner's calls could not be read: ${error instanceof Error ? error.message : String(error)}`,
    ),
  );
  const scores = await scoreDay(sql, day);
  await reconcileSnapshots(deps, session).catch((error: unknown) =>
    deps.log?.(
      `index outlook: ${day}: reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
    ),
  );
  const key = `outlook-outcome:${day}:${push.outcomes
    .map((o) => `${o.index}-${o.rebuiltClose ? 'rebuilt' : 'official'}`)
    .join(',')}`;
  const pushed = await send(deps, 'index_outlook_outcome', key, push);
  return { status: added > 0 ? 'recorded' : 'already', day, scores, pushed };
}

/** Scores a session's frozen numbers and the owner's call against its outcomes; returns rows added. */
export async function scoreDay(sql: postgres.Sql, day: string): Promise<number> {
  const outcomes = await sql<
    { index_id: string; rebuilt_close: boolean; cc: number; co: number | null; oc: number | null }[]
  >`select index_id, rebuilt_close, cc, co, oc from lab.outlook_outcome where day = ${day}`;
  const snapshots = await sql<{ snapshot: string; push: OutlookSnapshotPush }[]>`
    select snapshot, push from lab.outlook_snapshot where day = ${day}`;
  // The call that stands is the last entry; the server takes none at or after the open.
  const calls = await sql<{ index_id: string; direction: 'up' | 'down'; confidence: number }[]>`
    select distinct on (index_id) index_id, direction, confidence
      from lab.outlook_call where day = ${day} order by index_id, entered_at desc`;
  let added = 0;
  for (const o of outcomes) {
    const numbers: { label: string; snapshot: string; source: string; pUp: number }[] = [];
    for (const s of snapshots)
      for (const p of s.push.indexes.find((i) => i.index === o.index_id)?.predictions ?? [])
        numbers.push({ label: p.label, snapshot: s.snapshot, source: p.source, pUp: p.pUp });
    const call = calls.find((c) => c.index_id === o.index_id);
    // A pre-open call is a read of the day: scored close to close and on the session.
    if (call)
      for (const label of ['cc', 'oc'])
        numbers.push({ label, snapshot: 'call', source: 'owner', pUp: outlookCallPUp(call) });
    for (const n of numbers) {
      const ret = o[n.label as (typeof OUTLOOK_LABELS)[number]];
      if (ret === null) continue;
      const score = outlookScore(n.pUp, ret);
      const rows = await sql`
        insert into lab.outlook_score
          (day, index_id, label, snapshot, source, rebuilt_close, p_up, ret, up, hit, brier, log_loss)
        values (${day}, ${o.index_id}, ${n.label}, ${n.snapshot}, ${n.source}, ${o.rebuilt_close},
                ${n.pUp}, ${ret}, ${score.up}, ${score.hit}, ${score.brier}, ${score.logLoss})
        on conflict do nothing returning 1`;
      added += rows.length;
    }
  }
  return added;
}

// ---------------------------------------------------------------------------
// What the server knows: the owner's calls and when each snapshot arrived

interface ServerAnswer {
  entries: {
    day: string;
    index: string;
    direction: string;
    confidence: number;
    reason: string | null;
    enteredAt: string;
  }[];
  snapshots: { day: string; snapshot: OutlookSnapshot; receivedAt: string }[];
}

/** Copies every call entry and snapshot arrival time from `from` on into the record. */
export async function syncOutlookServer(
  deps: Pick<OutlookDeps, 'sql' | 'ask'>,
  from: string,
): Promise<{ calls: number; arrivals: number }> {
  const { sql } = deps;
  await ensureOutlookSchema(sql);
  const answer = await deps.ask<ServerAnswer>('index_outlook_calls', { from });
  let calls = 0;
  let arrivals = 0;
  for (const e of answer.entries) {
    const rows = await sql`
      insert into lab.outlook_call (day, index_id, entered_at, direction, confidence, reason)
      values (${e.day}, ${e.index}, ${e.enteredAt}, ${e.direction}, ${e.confidence}, ${e.reason})
      on conflict do nothing returning 1`;
    calls += rows.length;
  }
  for (const s of answer.snapshots) {
    const counts = Object.fromEntries(
      OUTLOOK_LABELS.map((l) => [l, outlookSnapshotCounts(s.day, s.snapshot, l, s.receivedAt)]),
    );
    const rows = await sql`
      insert into lab.outlook_arrival (day, snapshot, received_at, counts)
      values (${s.day}, ${s.snapshot}, ${s.receivedAt}, ${JSON.stringify(counts)}::text::jsonb)
      on conflict do nothing returning 1`;
    arrivals += rows.length;
  }
  return { calls, arrivals };
}

// ---------------------------------------------------------------------------
// Status

export interface OutlookStatusRow {
  day: string;
  snapshot: string;
  frozenAt: string | null;
  receivedAt: string | null;
  counts: Record<string, boolean> | null;
  version: string | null;
  lateMinutes: number | null;
  missed: string | null;
}

/** The last sessions' snapshots: frozen, arrived, in time, or missed and why. */
export async function outlookStatus(sql: postgres.Sql, sessions = 10): Promise<OutlookStatusRow[]> {
  await ensureOutlookSchema(sql);
  return sql<OutlookStatusRow[]>`
    with keys as (
      select day, snapshot from lab.outlook_snapshot
      union select day, snapshot from lab.outlook_missed
    ), recent as (
      select distinct day from keys order by day desc limit ${sessions}
    )
    select to_char(k.day, 'YYYY-MM-DD') as day, k.snapshot,
           to_char(s.frozen_at at time zone 'America/New_York', 'YYYY-MM-DD HH24:MI:SS') as "frozenAt",
           to_char(a.received_at at time zone 'America/New_York', 'YYYY-MM-DD HH24:MI:SS') as "receivedAt",
           a.counts, s.version, (s.run->>'lateMinutes')::int as "lateMinutes",
           (select m.reason from lab.outlook_missed m
             where m.day = k.day and m.snapshot = k.snapshot order by m.noted_at desc limit 1) as missed
      from keys k join recent r on r.day = k.day
      left join lab.outlook_snapshot s on s.day = k.day and s.snapshot = k.snapshot
      left join lab.outlook_arrival a on a.day = k.day and a.snapshot = k.snapshot
     order by k.day desc, k.snapshot`;
}
