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
import { exportMlParquet, type MlExport } from './lab-ml';
import { mlSummaryFile, refreshMlSummary, type MlSummaryJob } from './lab-summary';
import { join } from 'node:path';
import { LabRuns, noEngine, type LabRunExecutor } from './lab-runs';
import { labEngine, labLockbox } from './lab-engine';
import { ensurePython, runProcess, runTrainer, TRAINER_DIR, type RunResult } from './python';
import { fetchIndexSeries } from './lab-index';
import { outlookPrepare, readClosingQuotes, pythonOutlookStage } from './lab-outlook';
import { secReader } from './lab-earnings';
import { runOutlookClock } from './lab-outlook-clock';
import { backupOutlookRecord } from './outlook-backup';
import { BACKTEST_JOB, BACKTESTS_EVERY_MS, StudioBacktests } from './backtest-runner';
import { backtestChildScript, forkExecutor, resolveChildScript } from './backtest-child';
import { barStoreModule, loadBarStore, type OpenBarStore } from './backtest-store';
import { companionCommit, runnerCommit } from './commit';
import { dirname } from 'node:path';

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
/** Pattern Lab discovery runs (N744): the ML host asks for queued runs every five minutes. */
export const LAB_RUNS_EVERY_MS = 5 * 60_000;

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
  /** N817: back tests on the Mac Studio, when a market store and main's child are set up. */
  backtests?: StudioBacktests,
): Job[] {
  // Members whose bars stop short of the last day (delisted, halted) are tried
  // again only once a new day has closed, not every pass (N501).
  const factorAttempts = new Map<string, string>();
  return [
    {
      name: 'hello',
      everyMs: HELLO_EVERY_MS,
      run: async () => {
        const reply = await client.hello({ version: COMPANION_VERSION, platform: platformName() });
        return { seenAt: reply.seenAt };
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
      run: async () => {
        try {
          const pass = await runLabPass(store.sql, (requests) => cloud.bars(requests), client, {
            version: COMPANION_VERSION,
            platform: platformName(),
            ...(log ? { log } : {}),
            symbolBars: async (request) =>
              (await cloud.ask<LabSymbolBarsAnswer>('lab_symbol_bars', request)).bars,
            ...(mlSummary ? { mlSummaryFile: mlSummary.file } : {}),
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
          return { ...rest, ...extra };
        } catch (error) {
          if (error instanceof CompanionApiError && error.code === 'not_producer') {
            return { skipped: 'not the research producer' };
          }
          throw error;
        }
      },
    },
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
    ...(backtests
      ? [
          {
            // N817: one back test at a time from the queue, in the background, clear of the
            // index outlook's windows (backtest-runner.ts).
            name: BACKTEST_JOB,
            everyMs: BACKTESTS_EVERY_MS,
            run: () => backtests.pass(),
          },
        ]
      : []),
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
            runProcess(
              await ensurePython(options.home, options.log),
              ['-m', 'lab.features', '--out', join(options.home, 'lab', 'ml')],
              {
                cwd: TRAINER_DIR,
                env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: store.url },
                log: options.log,
              },
            );
    // A copy of the Parquet files on a folder Yong chooses (TM_ML_BACKUP_DIR or `ml-backup <dir>`).
    const backupDir = mlBackupDir(options.config.mlBackupDir);
    const mlBackup =
      mlExport && backupDir
        ? () => backupMlStore(join(options.home, 'lab', 'ml'), backupDir)
        : undefined;
    const mlSummary: MlSummaryJob | undefined = mlExport
      ? {
          file: mlSummaryFile(options.home),
          build: async () =>
            runProcess(
              await ensurePython(options.home, options.log),
              ['-m', 'lab.meta', 'summary', '--home', options.home],
              {
                cwd: TRAINER_DIR,
                env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: store.url },
                log: options.log,
              },
            ),
        }
      : undefined;
    // N817: back tests on the Mac Studio, only with both the market store module and main's
    // child script set (`backtest-store`, `backtest-child`); the engine is main's, never ours.
    const backtests =
      options.labExecutor || options.trainer
        ? undefined
        : await studioBacktests(options, client, cloud);
    const labRuns = new LabRuns(store.sql, client, cloud, labExecutor, {
      log: options.log,
      ...(options.labExecutor || options.trainer ? {} : { lockbox: labLockbox(engineOptions) }),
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
              closingQuotes: (day, now) =>
                readClosingQuotes(store.sql, outlookCloud, day, now, options.log),
              // The publishers' files while the finished session waits for its official closes,
              // with the owner's FRED key when saved.
              readFiles: (sql) =>
                fetchIndexSeries(sql, {
                  ...(options.config.fredApiKey ? { fredKey: options.config.fredApiKey } : {}),
                }),
              log: options.log,
              ...(backupDir
                ? { backup: () => backupOutlookRecord(store.sql, options.home, backupDir) }
                : {}),
            },
            clockStop.signal,
          );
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
          backtests,
        ),
        options.signal,
        {
          ...options.hooks,
          log: options.log,
          onResult: (job, outcome) => recordJob(store.sql, job, outcome),
        },
      );
    } finally {
      // A back test still running goes back to the queue, to run again later.
      await backtests?.shutdown().catch(() => undefined);
      // The store closes only after the clock's last look has finished.
      stopClock();
      options.signal.removeEventListener('abort', stopClock);
      await outlookClock;
    }
  } finally {
    await store.stop();
  }
}

/**
 * N817 on the 41fcca70 companion: the back-test runner, or undefined (and a log line) when the
 * market store module or main's child script is not set or does not load. A wrong path never
 * stops the companion; it then claims no back test.
 */
async function studioBacktests(
  options: RunOptions,
  client: CompanionClient,
  cloud: CloudData,
): Promise<StudioBacktests | undefined> {
  const storeModule = barStoreModule(options.config.barStoreModule);
  const childPath = backtestChildScript(options.config.backtestChildScript);
  if (!storeModule) return undefined;
  if (!childPath) {
    options.log(
      'back tests: off, no back-test child script is set (`tm-companion backtest-child`)',
    );
    return undefined;
  }
  let open: OpenBarStore;
  let script: string;
  try {
    script = await resolveChildScript(childPath);
    open = await loadBarStore(storeModule);
  } catch (error) {
    options.log(`back tests: off, ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  // Before each claim the child script must still be there: a missing engine claims nothing.
  const openStore: OpenBarStore = async () => {
    await resolveChildScript(script);
    return open();
  };
  // ran_commit: the checkout whose engine runs the package (main's), not this companion's.
  // runner_commit (N820): this companion's own checkout. commit.ts says which variable names
  // which; the log line lets an install check both.
  const engine = companionCommit(process.env, undefined, dirname(script));
  const runner = runnerCommit();
  options.log(
    `back tests: engine commit ${engine ?? 'not known'}, runner commit ${runner ?? 'not known'}`,
  );
  return new StudioBacktests({
    client,
    cloud,
    openStore,
    execute: forkExecutor({ storeModule, script }),
    commit: engine,
    runnerCommit: runner,
    log: options.log,
  });
}
