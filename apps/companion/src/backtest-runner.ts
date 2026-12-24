import { CompanionApiError, type CompanionClient } from './api';
import type { BacktestExecutor, StudioProgress } from './backtest-child';
import type { OpenBarStore } from './backtest-store';
import { claimBlocked, windowAt } from './backtest-windows';
import type { CloudData } from './cloud-data';

/**
 * Back tests on the Mac Studio (N817, ADR 0223): when the owner sets "Back tests run on" to the
 * Mac Studio, the companion on the ML host asks the cloud for the next waiting back test, runs
 * it from the run's work package with bars from its own market store, renews the lease each
 * minute with its progress, and sends the result (or the failure) back. All outbound, under
 * the pairing token.
 *
 * One back test at a time, in the background, so the companion's other jobs and its check-ins
 * carry on. Never in or near the index outlook's windows (backtest-windows.ts): none is claimed
 * from 20 minutes before a window to its end, and one still running when a window opens is
 * stopped and handed back to the queue, to run again after it.
 */

/**
 * The cloud's answer to `backtest_claim`: main's @tm/db `BacktestClaimAnswer` (9d62b6e4),
 * copied here because this companion's @tm/db (41fcca70) predates it. `package` is the run's
 * work package as main's `encodeWorkPackage` writes it; it is handed to the child untouched.
 */
export interface BacktestClaimAnswer {
  run: { runId: string; leaseSeconds: number; package: string } | null;
  skipped: { runId: string; outcome: 'failed' | 'options_wait' }[];
}

export const BACKTEST_JOB = 'backtests';
/** How often the job looks for a back test while none runs. */
export const BACKTESTS_EVERY_MS = 60_000;
/** How often a running back test renews its lease (the lease is 5 minutes). */
export const HEARTBEAT_EVERY_MS = 60_000;

export interface StudioBacktestsOptions {
  client: Pick<
    CompanionClient,
    | 'backtestHeartbeat'
    | 'backtestComplete'
    | 'backtestFail'
    | 'backtestRelease'
    | 'backtestCanceled'
  >;
  cloud: Pick<CloudData, 'ask'>;
  /** The market store; absent when none is set up on this computer, and nothing is claimed. */
  openStore?: OpenBarStore | undefined;
  execute: BacktestExecutor;
  /**
   * The commit of the engine that runs the package (recorded as ran_commit, which parity
   * compares): on this build, main's checkout that holds the child script.
   */
  commit: string | null;
  /**
   * N820: this companion's own commit, the runner that claims and runs it (recorded as
   * runner_commit). Sent only when known; a worker from before N820 drops it.
   */
  runnerCommit?: string | null;
  now?: () => Date;
  log?: (line: string) => void;
  /** Starts the heartbeat timer; tests drive `tick` themselves. */
  every?: (ms: number, fn: () => void) => () => void;
}

interface Current {
  runId: string;
  abort: AbortController;
  /** Why it was stopped, once it was. */
  stopped?: 'window' | 'canceled' | 'lost' | 'stopping';
  progress: StudioProgress;
  done: Promise<void>;
}

const defaultEvery = (ms: number, fn: () => void) => {
  const timer = setInterval(fn, ms);
  return () => clearInterval(timer);
};

export class StudioBacktests {
  private current: Current | undefined;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  /** What the last run ended as, for the job's status line. */
  last: { runId: string; outcome: string } | undefined;

  constructor(private readonly options: StudioBacktestsOptions) {
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => undefined);
  }

  /** The run working now, if any. */
  get running(): string | undefined {
    return this.current?.runId;
  }

  /** Waits for the run in progress to end (tests and shutdown). */
  async settle(): Promise<void> {
    await this.current?.done;
  }

  /** One pass of the job: look at the clock, then ask for a run when none is working. */
  async pass(): Promise<Record<string, unknown>> {
    // The heartbeat timer looks after a run in progress.
    if (this.current) return { running: this.current.runId };
    if (!this.options.openStore) return { skipped: 'no market store is set up on this computer' };
    const blocked = claimBlocked(this.now());
    if (blocked) return { waiting: blocked, ...this.lastDetail() };
    const store = await this.options.openStore();
    let version;
    try {
      version = await store.version();
    } finally {
      await store.close().catch(() => undefined);
    }
    if (!version) return { skipped: 'the market store has no finished version yet' };
    let answer: BacktestClaimAnswer;
    try {
      answer = await this.options.cloud.ask<BacktestClaimAnswer>('backtest_claim', {
        commit: this.options.commit,
        ...(this.options.runnerCommit ? { runnerCommit: this.options.runnerCommit } : {}),
        store: version,
      });
    } catch (error) {
      // Only the research producer's companion is answered (O217).
      if (error instanceof CompanionApiError && error.code === 'not_producer')
        return { skipped: 'not the research producer' };
      throw error;
    }
    const skipped = answer.skipped.length > 0 ? { skippedRuns: answer.skipped.length } : {};
    if (!answer.run) return { claimed: null, ...skipped };
    // The answer can take a while (the worker builds the package); a window may be near now.
    const late = claimBlocked(this.now());
    if (late) {
      await this.options.client.backtestRelease(answer.run.runId, 'outlook_window');
      return { handedBack: answer.run.runId, waiting: late, ...skipped };
    }
    this.start(answer.run.runId, answer.run.package);
    return { claimed: answer.run.runId, ...skipped };
  }

  /**
   * The heartbeat: stops the run when an outlook window opens, else renews the lease with the
   * progress, and stops it when a cancel was asked or the lease is gone.
   */
  async tick(): Promise<void> {
    const run = this.current;
    if (!run || run.stopped) return;
    const open = windowAt(this.now());
    if (open) {
      this.log(`back test ${run.runId}: the ${open.name} window opens, handing it back`);
      await this.stop(run, 'window');
      return;
    }
    try {
      const lease = await this.options.client.backtestHeartbeat(run.runId, run.progress);
      if (lease.cancelRequested) await this.stop(run, 'canceled');
    } catch (error) {
      if (error instanceof CompanionApiError && error.code === 'lease_lost')
        await this.stop(run, 'lost');
      else this.log(`back test ${run.runId}: heartbeat failed: ${(error as Error).message}`);
    }
  }

  /** Stops the run in progress and hands it back to the queue (the companion is stopping). */
  async shutdown(): Promise<void> {
    const run = this.current;
    if (run && !run.stopped) await this.stop(run, 'stopping');
    await this.settle();
  }

  private lastDetail(): Record<string, unknown> {
    return this.last ? { last: `${this.last.runId}: ${this.last.outcome}` } : {};
  }

  private start(runId: string, packageText: string): void {
    const abort = new AbortController();
    const run: Current = {
      runId,
      abort,
      progress: { stage: 'loading', done: 0, total: 0 },
      done: Promise.resolve(),
    };
    this.current = run;
    const stopTimer = (this.options.every ?? defaultEvery)(HEARTBEAT_EVERY_MS, () => {
      void this.tick();
    });
    run.done = (async () => {
      try {
        const outcome = await this.options.execute(packageText, {
          signal: abort.signal,
          onProgress: (p) => {
            run.progress = p;
          },
        });
        stopTimer();
        if (run.stopped) {
          this.last = { runId, outcome: run.stopped };
          return;
        }
        if (outcome.ok) {
          run.progress = { stage: 'saving', done: run.progress.done, total: run.progress.total };
          await this.options.client.backtestHeartbeat(runId, run.progress).catch(() => undefined);
          const saved = await this.options.client.backtestComplete(
            runId,
            outcome.result,
            outcome.store,
          );
          this.last = { runId, outcome: saved.status };
        } else {
          await this.options.client.backtestFail(runId, outcome.message);
          this.last = { runId, outcome: 'failed' };
        }
        this.log(`back test ${runId}: ${this.last.outcome}`);
      } catch (error) {
        // The cloud could not be told; the lease lapses and the queue tries the run again.
        this.last = { runId, outcome: `not reported: ${(error as Error).message}` };
        this.log(`back test ${runId}: ${this.last.outcome}`);
      } finally {
        stopTimer();
        if (this.current === run) this.current = undefined;
      }
    })();
  }

  private async stop(run: Current, why: NonNullable<Current['stopped']>): Promise<void> {
    run.stopped = why;
    run.abort.abort();
    try {
      if (why === 'window' || why === 'stopping')
        await this.options.client.backtestRelease(
          run.runId,
          why === 'window' ? 'outlook_window' : 'stopping',
        );
      else if (why === 'canceled') await this.options.client.backtestCanceled(run.runId);
    } catch (error) {
      // The lease then lapses and the queue takes the run back by itself.
      this.log(`back test ${run.runId}: could not hand it back: ${(error as Error).message}`);
    }
  }
}
