import { ALPACA_FIRST_DAY, MAX_BACKTEST_BARS, studioMaxBars, type SeriesPlan } from '@tm/backtest';
import {
  groupMemberCount,
  LAB_HOST_OFFLINE_AFTER_MS,
  type BarInterval,
  type StrategyDefinition,
} from '@tm/domain';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit } from './audit';
import { recordSetupChange } from './setup';
import type { Database, Transaction } from './client';
import { backtestRuns } from './schema';

/**
 * Back tests on the Mac Studio (N817, ADR 0223 decisions 5 and 9). One owner's setting says
 * where back tests run: on Railway's worker (the default) or on the Mac Studio, the ML host,
 * through its companion. Nothing switches it by itself, and nothing falls back: while it is
 * the Studio, runs wait in the queue until the Studio claims them (`claim_studio_backtest_run`),
 * saying why they wait. The one exception is stated, not a fallback (N836): a run that reads
 * data the Studio's store does not serve is marked when it is queued (`studioServes`) and goes
 * to Railway's worker (`claim_backtest_run`), and its "Ran on" says so. The
 * companion never accepts connections: it claims, renews, finishes and hands back runs with
 * outbound calls under its pairing token, holding each lease as `studio:<connection id>`.
 */

export const BACKTEST_RUNS_ON = ['railway', 'studio'] as const;
export type BacktestRunsOn = (typeof BACKTEST_RUNS_ON)[number];

/** The name a Studio run records as "Ran on" (N812). */
export const STUDIO_RUNNER_NAME = 'Mac Studio';
/** The Studio's lease (seconds): its companion renews it every minute while the run works. */
export const STUDIO_LEASE_SECONDS = 300;
/** Attempts per run, as on Railway's worker (N774). */
export const STUDIO_MAX_ATTEMPTS = 2;
/**
 * The Studio counts as offline after this long without contacting the app: the ML host's rule
 * (it checks in every 15 minutes; 35 minutes without one reads offline).
 */
export const STUDIO_OFFLINE_AFTER_MS = LAB_HOST_OFFLINE_AFTER_MS;

/**
 * The bar sizes the Studio's store serves to every back test (N836). 5-minute bars since N862:
 * the 1-minute bars they are built from are filled, and their pairs match Railway's; hourly ones,
 * built from the same minutes, since N864. 15-, 30-minute and 4-hour bars (from the minutes) and
 * weekly bars (from the daily ones) since N955: no runner served them before.
 */
export const STUDIO_BARS: readonly BarInterval[] = [
  '1w',
  '1d',
  '4h',
  '1h',
  '30m',
  '15m',
  '5m',
  '1m',
];
/**
 * The first day the store's 1-minute bars are filled from (`backfill-minute`, N818): Alpaca's own
 * first day since N893. A run that reads 5-minute or hourly bars before it goes to Railway (N862);
 * days before Alpaca's first are not counted, since neither runner has bars for them.
 */
export const STUDIO_MINUTES_FROM = '2016-01-04';
/**
 * The sizes a run pinned to the Studio may read (N824): 5-minute and hourly (N844) bars too,
 * whose minutes the store then fetches for that run alone (N834), so pairs can be compared
 * before they are routed.
 */
export const STUDIO_PINNED_BARS: readonly BarInterval[] = STUDIO_BARS;

/**
 * Whether every back test with option legs runs on the Studio: yes since N867, with its store's
 * options filled (`backfill-options`) and the running strategies' pairs equal to Railway's. When
 * false, only a pinned one does (N846).
 */
export const STUDIO_OPTIONS: boolean = true;

/** Whether the Studio serves everything a run reads (N836); `pinned` when an admin pins it there. */
export const studioServes = (
  run: {
    optionsLegs: boolean;
    /** Each series the run reads: its bar size and the first day read, warm-up included. */
    series: readonly { interval: BarInterval; from: string }[];
  },
  pinned = false,
): boolean => {
  const bars = pinned ? STUDIO_PINNED_BARS : STUDIO_BARS;
  return (
    (pinned || STUDIO_OPTIONS || !run.optionsLegs) &&
    run.series.every(
      (s) =>
        bars.includes(s.interval) &&
        (pinned ||
          s.interval === '1d' ||
          s.interval === '1w' ||
          (s.from > ALPACA_FIRST_DAY ? s.from : ALPACA_FIRST_DAY) >= STUDIO_MINUTES_FROM),
    )
  );
};

/**
 * N1003 (ADR 0264): the most estimated bars a run may hold when it is queued. A run headed for
 * the Mac Studio (pinned there, or the setting is the Studio and its store serves the run) gets
 * the Studio's limit for its plan; any other run keeps Railway's. Should the setting change to
 * Railway before the run is claimed, Railway's worker refuses it with its own limit's words.
 */
export function startBarLimit(
  plans: readonly SeriesPlan[],
  route: { pinnedRunner: string | null; railwayOnly: boolean; runsOn: BacktestRunsOn },
): number {
  const toStudio =
    route.pinnedRunner === 'studio' ||
    (route.pinnedRunner === null && !route.railwayOnly && route.runsOn === 'studio');
  return toStudio ? studioMaxBars(plans) : MAX_BACKTEST_BARS;
}

/** Why a queued run waits, when the setting is the Studio (null: it waits for Railway's worker). */
export type BacktestWaitingFor = 'studio' | 'studio_offline';

export interface BacktestRunnerStatus {
  runsOn: BacktestRunsOn;
  /** When the owner last changed the setting; null when it was never changed. */
  changedAt: string | null;
  /** The ML host's pairing, which is the Studio; null when no host is chosen. */
  studio: {
    name: string;
    /** Its last call or hello. */
    contactAt: string | null;
    version: string | null;
    commit: string | null;
    online: boolean;
  } | null;
}

/** The lease owner a Studio pairing holds runs under. */
export const studioWorkerId = (connectionId: string) => `studio:${connectionId}`;

/** The setting and the Studio's last contact. Any member may ask (a SECURITY DEFINER read). */
export async function backtestRunnerStatus(
  db: Database | Transaction,
  now: Date = new Date(),
): Promise<BacktestRunnerStatus> {
  const [row] = await db.execute<{
    runs_on: string;
    changed_at: Date | string | null;
    studio_name: string | null;
    studio_contact_at: Date | string | null;
    studio_version: string | null;
    studio_commit: string | null;
  }>(sql`select * from backtest_runner_status()`);
  const iso = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString() : null);
  const contactAt = iso(row?.studio_contact_at);
  return {
    runsOn: row?.runs_on === 'studio' ? 'studio' : 'railway',
    changedAt: iso(row?.changed_at),
    studio: row?.studio_name
      ? {
          name: row.studio_name,
          contactAt,
          version: row.studio_version,
          commit: row.studio_commit,
          online:
            contactAt !== null && now.getTime() - Date.parse(contactAt) < STUDIO_OFFLINE_AFTER_MS,
        }
      : null,
  };
}

/** Why a queued run waits under this status; null when Railway's worker will take it. */
export function backtestWaitingFor(
  run: { status: string; railwayOnly: boolean; pinnedRunner?: string | null },
  status: BacktestRunnerStatus,
): BacktestWaitingFor | null {
  // N824: a run pinned to the Studio waits for it whatever the setting says.
  // N836: a run the Studio cannot serve goes to Railway's worker whatever the setting says.
  const toStudio =
    run.pinnedRunner === 'studio' || (status.runsOn === 'studio' && !run.railwayOnly);
  if (run.status !== 'queued' || !toStudio) return null;
  return status.studio?.online ? 'studio' : 'studio_offline';
}

/** The words for each wait, the same on the page, in the list and for an agent. */
export const BACKTEST_WAITING_TEXT: Record<BacktestWaitingFor, string> = {
  studio: 'Waiting for the Mac Studio',
  studio_offline: 'The Mac Studio is offline; this run waits until it is back',
};

/**
 * The owner's click (a platform admin): where back tests run from now on. Runs already
 * running finish where they are; waiting runs go to whichever runner the setting names.
 */
export async function setBacktestRunsOn(
  tx: Transaction,
  userId: string,
  runsOn: BacktestRunsOn,
): Promise<void> {
  const [before] = await tx.execute<{ runs_on: string }>(
    sql`select runs_on from backtest_runner_status()`,
  );
  await tx.execute(sql`select set_backtest_runs_on(${runsOn})`);
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'backtest.runs_on_changed',
    resourceType: 'backtest_runner_setting',
    context: { from: before?.runs_on ?? 'railway', to: runsOn },
  });
  // N911: Patterns › Setup's recent changes.
  if ((before?.runs_on ?? 'railway') !== runsOn)
    await recordSetupChange(tx, {
      at: new Date().toISOString(),
      kind: 'switch',
      what: 'backtests.runs_on',
      from: before?.runs_on ?? 'railway',
      to: runsOn,
    });
}

/**
 * N947: the most stocks a back test may read to count as short. A run of one stock takes 2 to 6
 * seconds on the Studio, 1-minute bars over six months included (S00507, Dec 29 2026).
 */
export const SHORT_RUN_MAX_INSTRUMENTS = 10;

/**
 * Whether a back test is short enough to run near the afternoon outlook runs (N947): at most
 * 10 stocks, counting a group's members (or the members a run picked), and no option legs.
 */
export function isShortRun(work: {
  definition: StrategyDefinition;
  inputs: { symbols?: readonly string[] | undefined };
  instruments: { size: number };
  options: boolean;
}): boolean {
  if (work.options) return false;
  if (work.instruments.size > SHORT_RUN_MAX_INSTRUMENTS) return false;
  if (work.definition.trade.kind !== 'group') return true;
  const members = work.inputs.symbols
    ? new Set(work.inputs.symbols).size
    : groupMemberCount(work.definition);
  return members <= SHORT_RUN_MAX_INSTRUMENTS;
}

/**
 * The ML host's claim (N817): a run and its tenant, or null when none is for the Studio. With
 * `shortOnly` (N947) runs already handed back as too long (`studio_long`) are passed over.
 */
export async function claimStudioBacktestRun(
  db: Database,
  connectionId: string,
  options: { leaseSeconds: number; maxAttempts: number; shortOnly?: boolean } = {
    leaseSeconds: STUDIO_LEASE_SECONDS,
    maxAttempts: STUDIO_MAX_ATTEMPTS,
  },
): Promise<{ runId: string; userId: string } | null> {
  const rows = await db.execute<{ claimed_id: string; claimed_user: string }>(
    sql`select * from claim_studio_backtest_run(${connectionId}::uuid, ${options.leaseSeconds}, ${options.maxAttempts}, ${options.shortOnly ?? false})`,
  );
  const row = rows[0];
  return row ? { runId: row.claimed_id, userId: row.claimed_user } : null;
}

/** The tenant of a run this pairing holds; null when it holds no lease on it. */
export async function studioRunOwner(
  db: Database | Transaction,
  runId: string,
  connectionId: string,
): Promise<string | null> {
  const [row] = await db.execute<{ owner: string | null }>(
    sql`select studio_backtest_owner(${runId}::uuid, ${connectionId}::uuid) as owner`,
  );
  return row?.owner ?? null;
}

const held = (runId: string, worker: string) =>
  and(
    eq(backtestRuns.id, runId),
    eq(backtestRuns.leaseOwner, worker),
    eq(backtestRuns.status, 'running'),
  );

/** The Studio's market-store version and data-through day, beside ran_on (ADR 0223, 5). */
export interface StudioStore {
  version: string;
  /** YYYY-MM-DD; null when the store does not say. */
  dataThrough: string | null;
  /** N836: what the store read for this run before it started, with the days. */
  fetched?: string | null | undefined;
}

/** Records the store the Studio reads this run's bars from. False if the lease is gone. */
export async function recordStudioStore(
  tx: Transaction,
  runId: string,
  worker: string,
  store: StudioStore,
): Promise<boolean> {
  const rows = await tx
    .update(backtestRuns)
    .set({
      storeVersion: store.version.slice(0, 64),
      dataThrough: store.dataThrough,
      storeFetched: store.fetched?.slice(0, 500) ?? null,
    })
    .where(held(runId, worker))
    .returning({ id: backtestRuns.id });
  return rows.length > 0;
}

/** The note of a run Railway took because the Studio's store was busy (N851). */
export const STORE_BUSY_NOTE =
  "The Mac Studio's market store was being written to (a download or the nightly update) and lacked data for this run, so the run was sent to Railway.";

/** The note of a run Railway took because it ends before a ticker's present share began (N902). */
export const EARLIER_SHARE_NOTE =
  "The run ends before the present share of one of its tickers began to trade. The Mac Studio's market store has no daily bars of the earlier share, so the run was sent to Railway.";

/**
 * Hands a run back to the queue untouched (N817): the Studio stops it before an index-outlook
 * window, or finds it trades options. The attempt is not counted, and what the claim wrote
 * is cleared. With `optionsLegs` the run is marked for Railway's worker, which then takes it
 * whatever the setting (N836), and any pin to the Studio is dropped. `toRailway` marks it the same
 * way for another reason, which is kept as the run's note (N851).
 */
export async function releaseRun(
  tx: Transaction,
  runId: string,
  worker: string,
  options: { optionsLegs?: boolean; toRailway?: { note: string }; long?: boolean } = {},
): Promise<boolean> {
  const rows = await tx
    .update(backtestRuns)
    .set({
      status: 'queued',
      leaseOwner: null,
      leaseExpiresAt: null,
      attempts: sql`greatest(${backtestRuns.attempts} - 1, 0)`,
      startedAt: sql`case when ${backtestRuns.attempts} <= 1 then null else ${backtestRuns.startedAt} end`,
      progress: null,
      ranOn: null,
      ranCommit: null,
      runnerCommit: null,
      claimedUnder: null,
      storeVersion: null,
      dataThrough: null,
      storeFetched: null,
      ...(options.optionsLegs ? { optionsLegs: true } : {}),
      ...(options.optionsLegs || options.toRailway
        ? { railwayOnly: true, pinnedRunner: null }
        : {}),
      ...(options.toRailway ? { runNote: options.toRailway.note.slice(0, 500) } : {}),
      // N947: too long for a short-only claim; the next claim without it takes it.
      ...(options.long ? { studioLong: true } : {}),
    })
    .where(held(runId, worker))
    .returning({ id: backtestRuns.id });
  return rows.length > 0;
}

/** Largest result the Studio may send (its JSON): a big group run's trades and timeline. */
export const STUDIO_RESULT_MAX_BYTES = 64 * 1024 * 1024;

/**
 * The shape a Studio result must have before `completeRun` stores it (N817): what the run
 * record, its trades and its timeline pages read. The rest of the result is kept as sent.
 *
 * Kinds only, no lengths (N830): the engine writes these texts and Railway stores the same ones
 * unchecked. Some grow with the run (a data note is its own warning code, and one warning names
 * every stock whose bars stop), and STUDIO_RESULT_MAX_BYTES bounds the whole.
 */
export const StudioBacktestResult = z.looseObject({
  engineVersion: z.string().min(1),
  dataVersions: z.array(z.string()),
  assumptions: z.array(z.string()),
  sharpeMethod: z.string(),
  metrics: z.record(z.string(), z.unknown()),
  equity: z.array(z.unknown()),
  trades: z.array(
    z.looseObject({
      cycle: z.number().int().min(0),
      status: z.enum(['closed', 'open', 'aborted']),
      entryTime: z.string().nullable(),
      exitTime: z.string().nullable(),
      legs: z.array(z.unknown()),
      grossPnl: z.string(),
      costs: z.string(),
      netPnl: z.string(),
      returnPct: z.string().nullable(),
    }),
  ),
  fills: z.array(z.unknown()),
  contributions: z.array(z.unknown()),
  warnings: z.array(z.looseObject({ code: z.string(), message: z.string(), count: z.number() })),
  timeline: z.array(z.unknown()).optional(),
  /** A traced run's session rows (N997), stored in pages like the timeline. */
  trace: z.array(z.unknown()).optional(),
  /** A traced group run's rows (N998), stored in the same pages. */
  groupTrace: z.array(z.unknown()).optional(),
});

/** The progress a Studio heartbeat reports (N775's shape). */
export const StudioBacktestProgress = z.object({
  // N949: `waiting_update` while the run waits for the store's update to end for `symbols`.
  stage: z.enum(['loading', 'simulating', 'saving', 'waiting_update']),
  done: z.number().int().min(0),
  total: z.number().int().min(0),
  symbols: z.array(z.string().max(32)).max(20).optional(),
});
