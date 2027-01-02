import { labSavedEvents } from './lab-event-saved';
import { backupMlStore, mlBackupDir, type MlBackupResult } from './ml-backup';
import type { LabSymbolBarsAnswer } from '@tm/db';
import { arch, platform } from 'node:os';
import { CompanionApiError, CompanionClient } from './api';
import type { CompanionConfig } from './config';
import { runJobs, type Job, type SchedulerHooks, type StopReason } from './scheduler';
import { startLocalStore, type LocalStore } from './store';
import { pullReference, recordJob } from './sync';
import { CloudData, type CloudDataOptions } from './cloud-data';
import { pushCoverageReport, runFactorPass, runFeaturePass } from './features';
import { FLOW_FILL_EVERY_MS, FLOW_FILL_JOB, runFlowFill } from './flow';
import { mineOnce, type MinerRunner } from './mining';
import { pushMlOutputs, refusedPushes, syncMlMirror } from './ml';
import { runLabPass } from './lab';
import {
  ASK_AT_NIGHT_MS,
  ASK_EVERY_MS,
  awaitingNightCopy,
  lastCopyAt,
  readLabCopy,
  storeLayOut,
  type LabCopyJob,
} from './lab-copy';
import { exportMlParquet, type MlExport } from './lab-ml';
import { mlSummaryFile, refreshMlSummary, type MlSummaryJob } from './lab-summary';
import { join } from 'node:path';
import { LabRuns, noEngine, type LabRunExecutor } from './lab-runs';
import { labEngine, labLockbox } from './lab-engine';
import { ensurePython, runProcess, runTrainer, TRAINER_DIR, type RunResult } from './python';
import { fetchIndexSeries } from './lab-index';
import { outlookPrepare, pythonOutlookStage } from './lab-outlook';
import { secReader } from './lab-earnings';
import { runOutlookClock } from './lab-outlook-clock';
import { backupOutlookRecord } from './outlook-backup';
import {
  BACKTEST_JOB,
  BACKTESTS_EVERY_MS,
  backtestSlots,
  StudioBacktests,
} from './backtest-runner';
import { forkExecutor } from './backtest-child';
import { joinTraceFeatures, sqlFeatureReader } from './trace-features';
import { barStoreModule, loadBarStore } from './backtest-store';
import { claimBlocked } from './backtest-windows';
import { INTRADAY_BARS } from './lab-hourly';
import { intradayRefresher } from './lab-intraday-refresh';

/** How often the nightly intraday refresh looks whether it is owed (N938). */
const INTRADAY_REFRESH_EVERY_MS = 15 * 60_000;
import { companionCommit } from './commit';
import { StudioTimingHolder } from './studio-timing';
import { inNightWindow, nyClockOf, type SetupReport } from '@tm/domain';
import { buildSetupReport, resultLine, setupJobId, setupTracker } from './setup-report';

/** The companion's version, sent with each hello. */
export const COMPANION_VERSION = '0.4.0';
/** The cloud counts a companion offline after 48 hours; a hello every 15 minutes keeps it current. */
export const HELLO_EVERY_MS = 15 * 60_000;
/** Instruments and membership change slowly; once a day, and at every start. */
export const REFERENCE_EVERY_MS = 24 * 3_600_000;

/** The trainer's catch-up: daily, like the cloud's cron (a no-op when nothing is due). */
export const ML_EVERY_MS = 24 * 3_600_000;
/** The feature writer, like the cloud's snapshot loop: a chunk of dates every ten minutes. */
export const FEATURES_EVERY_MS = 10 * 60_000;
/** Pattern discovery's factor store, like the cloud's loop: a batch of members every ten minutes. */
export const FACTORS_EVERY_MS = 10 * 60_000;
/** Queued pattern scans, like the cloud's miner: looked for every five minutes. */
export const MINING_EVERY_MS = 5 * 60_000;
/** Pattern Lab's data lake and features (N741): new bars are looked for every ten minutes. */
export const LAB_EVERY_MS = 10 * 60_000;
/** N949: the lab job's next pass, in the night: at once while features are owed and moving. */
export const LAB_AGAIN_MS = 1_000;
/** ... and every minute while the night's copy from the store is awaited. */
export const LAB_AWAIT_COPY_MS = 60_000;

/**
 * When the lab job runs next (N949), from the evening read until 08:00 New York: at once while
 * features are still owed and this pass made headway (rows written or a copy taken), every minute
 * while the night's copy is awaited; otherwise, and in the day, its usual ten minutes (undefined).
 */
export function labNextMs(
  detail: Record<string, unknown> | undefined,
  awaitingCopy: boolean,
  inNight: boolean,
): number | undefined {
  if (!inNight) return undefined;
  const n = (k: string) => (typeof detail?.[k] === 'number' ? (detail[k] as number) : 0);
  const owed = n('pendingFeatures') + n('pendingMlFeatures') > 0;
  const moved =
    n('featureRows') + n('mlFeatureRows') + n('mlLabelRows') > 0 ||
    detail?.copiedVersion !== undefined;
  if (owed && moved) return LAB_AGAIN_MS;
  if (awaitingCopy) return LAB_AWAIT_COPY_MS;
  return undefined;
}

/** Pattern Lab discovery runs (N744): the ML host asks for queued runs every two minutes (N954). */
export const LAB_RUNS_EVERY_MS = 2 * 60_000;

export const platformName = () => `${platform()}-${arch()}`;

/** Runs the trainer against the local store; tests pass a stand-in. */
export type TrainerRunner = (storeUrl: string) => Promise<RunResult>;

export function companionJobs(
  store: LocalStore,
  client: CompanionClient,
  trainer: TrainerRunner,
  cloud: CloudData = new CloudData(client),
  miner?: MinerRunner,
  labRuns: LabRuns = new LabRuns(store.sql, client, cloud, noEngine),
  log?: (line: string) => void,
  /** The ML feature store's Parquet build (ADR 0210); tests leave it out. */
  mlExport?: MlExport,
  /** Copies the Parquet files to the backup folder after a build (ml-backup.ts). */
  mlBackup?: () => Promise<MlBackupResult>,
  /** Pattern Lab's daily summary, built after the Parquet files (lab-summary.ts). */
  mlSummary?: MlSummaryJob,
  /** N817: the code commit this companion runs, sent with each hello. */
  commit: string | null = null,
  /** N896: Pattern Lab's daily bars from the Mac Studio's market store; tests leave it out. */
  labCopy?: LabCopyJob,
  /** N909: Patterns › Setup's report, sent with each hello; tests leave it out. */
  setupReport?: () => Promise<SetupReport>,
  /** N938: the nightly refresh of the hourly, 5-minute and 1-minute tables; tests leave it out. */
  intradayRefresh?: () => Promise<Record<string, unknown>>,
  /** N949: the owner's job times, taken from each hello; tests leave it out (the defaults). */
  timing: StudioTimingHolder = new StudioTimingHolder(null),
): Job[] {
  // Members whose bars stop short of the last day (delisted, halted) are tried
  // again only once a new day has closed, not every pass (N501).
  const factorAttempts = new Map<string, string>();
  return [
    {
      name: 'hello',
      everyMs: HELLO_EVERY_MS,
      run: async () => {
        // A report that cannot be built is left out: the hello itself must go.
        const setup = setupReport
          ? await setupReport().catch((error: unknown) => {
              log?.(`setup report: not sent: ${String(error)}`);
              return undefined;
            })
          : undefined;
        const reply = await client.hello({
          version: COMPANION_VERSION,
          platform: platformName(),
          ...(commit ? { commit } : {}),
          ...(setup ? { setup } : {}),
        });
        // N949: the owner's job times; a change is used from the next pass of each job on.
        const changed = await timing.take(reply.timing).catch((error: unknown) => {
          log?.(`job times: not taken: ${String(error)}`);
          return [];
        });
        labRuns.setSlots(timing.current().discoverySlots);
        if (changed.length) log?.(`job times: ${JSON.stringify(timing.current())}`);
        return { seenAt: reply.seenAt, ...(changed.length ? { timingChanged: changed } : {}) };
      },
    },
    {
      name: 'reference',
      everyMs: REFERENCE_EVERY_MS,
      run: () => pullReference(store.sql, client),
    },
    {
      // ML feature snapshots and labels (ADR 0118), with data asked of the cloud.
      name: 'features',
      everyMs: FEATURES_EVERY_MS,
      run: async () => {
        await syncMlMirror(store.sql, client);
        try {
          const pass = await runFeaturePass(store.sql, cloud);
          return {
            snapshots: pass.snapshots.length,
            labels: pass.labels,
            pendingSnapshots: pass.pendingSnapshots,
            pendingLabels: pass.pendingLabels,
          };
        } catch (error) {
          // Only the research producer's companion builds shared research data (O217).
          if (error instanceof CompanionApiError && error.code === 'not_producer') {
            return { skipped: 'not the research producer' };
          }
          throw error;
        }
      },
    },
    {
      // Pattern discovery's factor store (ADR 0119), with data asked of the cloud.
      name: 'factors',
      everyMs: FACTORS_EVERY_MS,
      run: async () => {
        try {
          const pass = await runFactorPass(store.sql, cloud, { attempts: factorAttempts });
          // The coverage report goes up hourly (N499), so the cloud never reads a factor store.
          const coverage = await pushCoverageReport(store.sql, client);
          return {
            rows: pass.rows,
            members: pass.members,
            pending: pass.pending,
            ...(coverage ? { coverageSent: true } : {}),
          };
        } catch (error) {
          if (error instanceof CompanionApiError && error.code === 'not_producer') {
            return { skipped: 'not the research producer' };
          }
          throw error;
        }
      },
    },
    {
      // Flow signals Phase 1 (N558, ADR 0152): the one-time fill of the two flow factors.
      name: FLOW_FILL_JOB,
      everyMs: FLOW_FILL_EVERY_MS,
      run: async () => {
        try {
          return { ...(await runFlowFill(store.sql, cloud)) };
        } catch (error) {
          if (error instanceof CompanionApiError && error.code === 'not_producer') {
            return { skipped: 'not the research producer' };
          }
          throw error;
        }
      },
    },
    ...(miner
      ? [
          {
            // Pattern mining (ADR 0120): a queued scan from the cloud, mined on the local store.
            name: 'mining',
            everyMs: MINING_EVERY_MS,
            run: async () => {
              try {
                return { ...(await mineOnce(store.sql, store.url, client, cloud, miner)) };
              } catch (error) {
                if (error instanceof CompanionApiError && error.code === 'not_producer') {
                  return { skipped: 'not the research producer' };
                }
                throw error;
              }
            },
          },
        ]
      : []),
    {
      // Pattern Lab (requirements v0.1, N741, ADR 0205): bars, features, checks, status.
      name: 'lab',
      everyMs: LAB_EVERY_MS,
      // N949: no waiting in the night once the store's update is in: features still owed after a
      // pass that made headway are worked on at once, and the store is looked at every minute
      // until the night's copy comes.
      nextMs: (detail) =>
        labNextMs(
          detail,
          labCopy?.hurry?.on ?? false,
          inNightWindow(nyClockOf(new Date()), timing.current().eveningAt, '08:00'),
        ),
      run: async () => {
        try {
          if (labCopy?.hurry) {
            labCopy.hurry.on = awaitingNightCopy(
              new Date(),
              await lastCopyAt(store.sql),
              timing.current().nightAt,
            );
          }
          const pass = await runLabPass(store.sql, (requests) => cloud.bars(requests), client, {
            // N949: when the session's bars are read a second time.
            finalClock: timing.current().eveningAt,
            version: COMPANION_VERSION,
            platform: platformName(),
            ...(log ? { log } : {}),
            symbolBars: async (request) =>
              (await cloud.ask<LabSymbolBarsAnswer>('lab_symbol_bars', request)).bars,
            ...(mlSummary ? { mlSummaryFile: mlSummary.file } : {}),
            ...(labCopy ? { copy: labCopy } : {}),
            // The feature store's Parquet files, once every instrument has caught up, then
            // the daily summary; both before the status push so it carries them this pass.
            beforeStatus: async (ready) => {
              const parquet =
                mlExport && ready ? await exportMlParquet(store.sql, mlExport, log) : null;
              const backup = parquet && mlBackup ? await mlBackup() : null;
              if (backup) log?.(`lab ml_v1 backup: ${backup.status}, ${backup.note}`);
              const summary =
                mlSummary && ready
                  ? await refreshMlSummary(mlSummary, parquet !== null, log)
                  : null;
              return {
                mlParquetThrough: parquet?.last_day ?? null,
                ...(backup ? { mlBackup: backup.status } : {}),
                ...(summary ? { mlSummary: summary } : {}),
              };
            },
          });
          const { extra, ...rest } = pass;
          if (labCopy?.hurry && pass.copiedVersion !== undefined) labCopy.hurry.on = false;
          return { ...rest, ...extra };
        } catch (error) {
          if (error instanceof CompanionApiError && error.code === 'not_producer') {
            return { skipped: 'not the research producer' };
          }
          throw error;
        }
      },
    },
    ...(intradayRefresh
      ? [
          {
            // N938: after each night's copy of the daily bars, the intraday tables catch up,
            // in the background.
            name: 'lab-intraday',
            everyMs: INTRADAY_REFRESH_EVERY_MS,
            run: intradayRefresh,
          },
        ]
      : []),
    {
      // Pattern Lab discovery runs (N744, ADR 0208): ask for queued runs, start one in
      // the background, hand on cancels. The run itself never holds up the other jobs.
      name: 'lab-runs',
      everyMs: LAB_RUNS_EVERY_MS,
      run: async () => {
        try {
          return await labRuns.pass();
        } catch (error) {
          if (error instanceof CompanionApiError && error.code === 'not_producer') {
            return { skipped: 'not the research producer' };
          }
          throw error;
        }
      },
    },
    {
      // ML (ADR 0117): mirror the cloud's runs, train locally, push what is new.
      name: 'ml',
      everyMs: ML_EVERY_MS,
      run: async () => {
        const mirror = await syncMlMirror(store.sql, client);
        const trained = await trainer(store.url);
        if (trained.code !== 0) {
          throw new Error(`The trainer stopped: ${trained.tail.at(-1) ?? `exit ${trained.code}`}`);
        }
        let pushed;
        try {
          pushed = await pushMlOutputs(store.sql, client);
        } catch (error) {
          // Only the research producer's companion publishes (O216); others just train.
          if (error instanceof CompanionApiError && error.code === 'not_producer') {
            return { ...mirror, pushed: 'not the research producer' };
          }
          throw error;
        }
        const refused = await refusedPushes(client);
        return {
          ...mirror,
          pushed,
          refused: refused.length,
          ...(refused[0] ? { lastRefusal: `${refused[0].clientKey}: ${refused[0].error}` } : {}),
        };
      },
    },
  ];
}

export interface RunOptions {
  home: string;
  config: CompanionConfig;
  signal: AbortSignal;
  log: (line: string) => void;
  fetch?: typeof fetch;
  hooks?: Omit<SchedulerHooks, 'log' | 'onResult'>;
  /** Stand-in for the Python trainer (tests). */
  trainer?: TrainerRunner;
  /** Stand-in for the Python pattern miner (tests); without either, the real one runs. */
  miner?: MinerRunner;
  /** Does a Pattern Lab run's work (N744); until the engine ships, runs stop with a reason. */
  labExecutor?: LabRunExecutor;
  /** How data requests to the cloud are polled (tests make it quick). */
  cloud?: Omit<CloudDataOptions, 'signal'>;
}

/** Starts the local store and runs the jobs until stopped or unpaired. */
export async function runCompanion(options: RunOptions): Promise<StopReason> {
  const store = await startLocalStore({
    home: options.home,
    port: options.config.pgPort,
    password: options.config.pgPassword,
    log: options.log,
  });
  try {
    const client = new CompanionClient({
      apiBase: options.config.apiBase,
      token: options.config.token,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    const trainer: TrainerRunner =
      options.trainer ??
      (async (storeUrl) =>
        runTrainer({
          python: await ensurePython(options.home, options.log),
          storeUrl,
          log: options.log,
          signal: options.signal,
        }));
    const cloud = new CloudData(client, { ...options.cloud, signal: options.signal });
    // The real miner runs only alongside the real trainer; a test passes its own or none.
    const miner: MinerRunner | undefined =
      options.miner ??
      (options.trainer
        ? undefined
        : async (storeUrl) =>
            runTrainer({
              python: await ensurePython(options.home, options.log),
              storeUrl,
              log: options.log,
              signal: options.signal,
              mode: 'miner',
            }));
    // The real engine runs only alongside the real trainer; a test passes its own or none.
    const labExecutor =
      options.labExecutor ??
      (options.trainer
        ? noEngine
        : labEngine({
            client,
            storeUrl: store.url,
            python: () => ensurePython(options.home, options.log),
            log: options.log,
          }));

    const engineOptions = {
      client,
      storeUrl: store.url,
      python: () => ensurePython(options.home, options.log),
      log: options.log,
    };
    // The ML feature store's Parquet files go in the companion's data folder (ADR 0210).
    const mlExport: MlExport | undefined =
      options.labExecutor || options.trainer
        ? undefined
        : async () =>
            timedRun('step:ml-features', async () =>
              runProcess(
                await ensurePython(options.home, options.log),
                ['-m', 'lab.features', '--out', join(options.home, 'lab', 'ml')],
                {
                  cwd: TRAINER_DIR,
                  env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: store.url },
                  log: options.log,
                },
              ),
            );
    // A copy of the Parquet files on a folder Yong chooses (TM_ML_BACKUP_DIR or `ml-backup <dir>`).
    const backupDir = mlBackupDir(options.config.mlBackupDir);
    const mlBackup =
      mlExport && backupDir
        ? () =>
            setupTracker.time(
              'studio.ml-backup',
              () => backupMlStore(join(options.home, 'lab', 'ml'), backupDir),
              (r) => `${r.status}: ${r.note}`,
            )
        : undefined;
    const mlSummary: MlSummaryJob | undefined = mlExport
      ? {
          file: mlSummaryFile(options.home),
          build: async () =>
            timedRun('step:ml-summary', async () =>
              runProcess(
                await ensurePython(options.home, options.log),
                ['-m', 'lab.meta', 'summary', '--home', options.home],
                {
                  cwd: TRAINER_DIR,
                  env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: store.url },
                  log: options.log,
                },
              ),
            ),
        }
      : undefined;
    // N817: back tests on the Mac Studio, read from the market store module the owner set.
    const commit = companionCommit();
    const storeModule = barStoreModule(options.config.barStoreModule);
    const openStore =
      storeModule && !options.labExecutor && !options.trainer
        ? await loadBarStore(storeModule).catch((error: unknown) => {
            // A wrong path must not stop the companion: it then runs no back tests.
            options.log(`back tests: off, the market store module did not load: ${String(error)}`);
            return undefined;
          })
        : undefined;
    // N896: the store's daily bars for Pattern Lab, once `lab-bars copy on` says so.
    const hurry = { on: false };
    const labCopy: LabCopyJob | undefined =
      options.labExecutor || options.trainer
        ? undefined
        : {
            settings: () => readLabCopy(options.home),
            hurry,
            layOut: trackedLayOut(
              storeLayOut({
                openStore,
                askEveryMs: () => (hurry.on ? ASK_AT_NIGHT_MS : ASK_EVERY_MS),
                run: async (args) =>
                  runProcess(await ensurePython(options.home, options.log), args, {
                    cwd: TRAINER_DIR,
                    env: {
                      PATH: process.env.PATH,
                      HOME: process.env.HOME,
                      TM_COMPANION_HOME: options.home,
                      DATABASE_URL: store.url,
                    },
                  }),
              }),
            ),
          };
    const backtests =
      storeModule && openStore
        ? new StudioBacktests({
            client,
            cloud,
            openStore,
            execute: forkExecutor({ storeModule }),
            finish: (result) => joinTraceFeatures(result, sqlFeatureReader(store.sql)),
            slots: backtestSlots(options.config.backtestSlots),
            engineCommit: () => companionCommit(),
            commit,
            log: options.log,
          })
        : undefined;
    // N949: the owner's job times as last given, until the first hello brings them again.
    const timing = await StudioTimingHolder.load(options.home);
    const labRuns = new LabRuns(store.sql, client, cloud, labExecutor, {
      log: options.log,
      slots: timing.current().discoverySlots,
      ...(options.labExecutor || options.trainer ? {} : { lockbox: labLockbox(engineOptions) }),
      ...(options.labExecutor || options.trainer
        ? {}
        : { savedEvents: labSavedEvents({ client, log: options.log }) }),
    });
    // The index outlook's clock (reading 30) runs beside the job loop: a long job there must
    // not hold a snapshot past its hour. Its requests give up after three minutes, so one
    // unanswered request cannot hold the next snapshot either. Tests with stand-ins leave it out.
    const clockStop = new AbortController();
    const stopClock = () => clockStop.abort();
    options.signal.addEventListener('abort', stopClock, { once: true });
    const outlookCloud = new CloudData(client, {
      ...options.cloud,
      signal: clockStop.signal,
      timeoutMs: 3 * 60_000,
    });
    const outlookClock =
      options.labExecutor || options.trainer
        ? Promise.resolve()
        : runOutlookClock(
            {
              sql: store.sql,
              client,
              ask: (kind, request) => outlookCloud.ask(kind, request),
              stage: pythonOutlookStage({
                home: options.home,
                python: () => ensurePython(options.home, options.log),
                storeUrl: store.url,
                log: options.log,
              }),
              prepare: outlookPrepare(
                store.sql,
                outlookCloud,
                options.log,
                // The SEC contact is the owner's (`lab-earnings contact`); without it no refresh,
                // and the pre-open model is withheld with that reason.
                options.config.secContact ? secReader(options.config.secContact) : undefined,
                undefined,
                // Each step's seconds in the log: the preparation's timing on live runs.
                {
                  step: (what, seconds) =>
                    options.log(`index outlook: ${what}: ${seconds.toFixed(1)} s`),
                  ...(options.config.fredApiKey ? { fredKey: options.config.fredApiKey } : {}),
                },
              ),
              // The publishers' files ahead of the pre-open run and while a finished session waits
              // for its official closes,
              // with the owner's FRED key when saved.
              readFiles: (sql, only) =>
                setupTracker.time(
                  'outlook.files',
                  () =>
                    fetchIndexSeries(sql, {
                      ...(only ? { only } : {}),
                      ...(options.config.fredApiKey ? { fredKey: options.config.fredApiKey } : {}),
                    }),
                  (results) => {
                    const failed = results.filter((r) => r.error).length;
                    return `${results.length - failed} read${failed ? `, ${failed} not read` : ''}`;
                  },
                ),
              log: options.log,
              ...(backupDir
                ? {
                    backup: () =>
                      setupTracker.time(
                        'outlook.backup',
                        () => backupOutlookRecord(store.sql, options.home, backupDir),
                        (r) => `${r.status}: ${r.note}`,
                      ),
                  }
                : {}),
            },
            clockStop.signal,
          );
    // The back tests have a loop of their own too (N868): a long job (a training, a mirror) must
    // not keep a waiting back test waiting.
    const backtestsStop = new AbortController();
    const backtestLoop = backtests
      ? runJobs(
          [{ name: BACKTEST_JOB, everyMs: BACKTESTS_EVERY_MS, run: () => backtests.pass() }],
          backtestsStop.signal,
          { ...options.hooks, log: options.log, ...trackedHooks(store.sql) },
        )
      : undefined;
    try {
      return await runJobs(
        companionJobs(
          store,
          client,
          trainer,
          cloud,
          miner,
          labRuns,
          options.log,
          mlExport,
          mlBackup,
          mlSummary,
          commit,
          labCopy,
          // N909: what this Studio runs and holds, with each hello (tests with stand-ins leave it out).
          options.labExecutor || options.trainer
            ? undefined
            : () =>
                buildSetupReport({
                  home: options.home,
                  sql: store.sql,
                  labRunSlots: timing.current().discoverySlots,
                  backtestSlots: backtests ? backtestSlots(options.config.backtestSlots) : null,
                  backupDir,
                }),
          openStore && labCopy
            ? intradayRefresher(store.sql, INTRADAY_BARS, {
                openStore,
                blocked: claimBlocked,
                window: () => ({
                  from: timing.current().nightAt,
                  until: timing.current().intradayUntil,
                }),
                runBusy: (period) => labRuns.busyOn(period),
                eventBusy: () => labRuns.busyOn('day'),
                log: options.log,
              })
            : undefined,
          timing,
        ),
        options.signal,
        { ...options.hooks, log: options.log, ...trackedHooks(store.sql) },
      );
    } finally {
      // The back tests still running go back to the queue, to run again later.
      backtestsStop.abort();
      await backtests?.shutdown().catch(() => undefined);
      await backtestLoop?.catch(() => undefined);
      // The store closes only after the clock's last look has finished.
      stopClock();
      options.signal.removeEventListener('abort', stopClock);
      await outlookClock;
    }
  } finally {
    await store.stop();
  }
}

/** Times a step as a run of its registry row (N909); the process's exit code says how it went. */
async function timedRun(step: string, run: () => Promise<RunResult>): Promise<RunResult> {
  const id = setupJobId(step);
  if (!id) return run();
  setupTracker.start(id);
  try {
    const result = await run();
    setupTracker.end(
      id,
      result.code === 0,
      result.code === 0 ? 'done' : (result.tail.at(-1) ?? `exit ${result.code}`),
    );
    return result;
  } catch (error) {
    setupTracker.end(id, false, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/** The store copy as a run only when it laid something out; "nothing new" keeps the last one. */
function trackedLayOut(layOut: LabCopyJob['layOut']): LabCopyJob['layOut'] {
  return (after) =>
    setupTracker.time(
      'studio.lab-copy',
      () => layOut(after),
      (r) =>
        'nothing' in r
          ? null
          : `store version ${r.version}, data through ${r.data_through}: ${r.instruments} stocks, ${r.rows} rows`,
    );
}

/** The job loop's hooks: each job's start and end for Patterns › Setup, and its sync state. */
function trackedHooks(sql: LocalStore['sql']): Pick<SchedulerHooks, 'onStart' | 'onResult'> {
  return {
    onStart: (job) => setupTracker.start(setupJobId(job)),
    onResult: async (job, outcome) => {
      setupTracker.end(
        setupJobId(job),
        outcome.ok,
        outcome.ok ? resultLine(outcome.detail) : outcome.error,
      );
      await recordJob(sql, job, outcome);
    },
  };
}
