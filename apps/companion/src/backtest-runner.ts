import {
  countsTowardHourlyLimit,
  decodeWorkPackage,
  STUDIO_HOURLY_MAX_PARALLEL,
} from '@tm/backtest';
import type { BacktestClaimAnswer } from '@tm/db';
import { cpus, totalmem } from 'node:os';
import { CompanionApiError, type CompanionClient } from './api';
import type { BacktestExecutor, StudioProgress } from './backtest-exec';
import type { OpenBarStore } from './backtest-store';
import { backtestClaimGate, backtestQuietAt } from './backtest-windows';
import type { CloudData } from './cloud-data';

/**
 * Back tests on the Mac Studio (N817, ADR 0223): when the owner sets "Back tests run on" to the
 * Mac Studio, the companion on the ML host asks the cloud for the next waiting back test, runs
 * it from the run's work package with bars from its own market store, renews the lease each
 * minute with its progress, and sends the result (or the failure) back. All outbound, under
 * the pairing token.
 *
 * Several back tests run side by side, each in its own process, as many as the computer carries
 * (`backtestSlots`, N868); when one ends the next is claimed at once. They are claimed one after
 * the other, so two never ask for the same run. Never in or near the index outlook's runs
 * (backtest-windows.ts, N947): none is claimed just before or inside a quiet window, those still
 * running when one opens are stopped and handed back to the queue, to run again after it, and
 * near the afternoon runs only short back tests are claimed.
 */

export const BACKTEST_JOB = 'backtests';
/** How often the job looks for waiting back tests; one that ends also makes it look (N868). */
export const BACKTESTS_EVERY_MS = 20_000;
/** How often a running back test renews its lease (the lease is 5 minutes). */
export const HEARTBEAT_EVERY_MS = 60_000;

/** The most back tests a computer may be set to run side by side (N868). */
export const MAX_BACKTEST_SLOTS = 12;
/** Side by side at most while the number is not set by hand. */
const MAX_AUTO_SLOTS = 6;
/** What one back test is given of the computer when the number is worked out. */
const CORES_PER_BACKTEST = 3;
const MEMORY_PER_BACKTEST_BYTES = 10 * 1024 ** 3;

/**
 * How many back tests run side by side (N868): the number set with `tm-companion backtest-slots`,
 * else a third of the cores and one for each 10 GB of memory, whichever is fewer, from 1 to 6
 * (6 on the Mac Studio: 18 cores, 64 GB). A simulation uses one core; the rest is room for the
 * store's Postgres and the research jobs.
 */
export function backtestSlots(
  configured: number | undefined,
  machine: { cores: number; memoryBytes: number } = {
    cores: cpus().length,
    memoryBytes: totalmem(),
  },
): number {
  if (configured !== undefined) return Math.min(Math.max(1, configured), MAX_BACKTEST_SLOTS);
  const fits = Math.min(
    Math.floor(machine.cores / CORES_PER_BACKTEST),
    Math.floor(machine.memoryBytes / MEMORY_PER_BACKTEST_BYTES),
  );
  return Math.min(Math.max(1, fits), MAX_AUTO_SLOTS);
}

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
   * N998: what the companion adds to a finished result before it is sent (a traced group run's
   * Pattern Lab features); the result as it came when absent.
   */
  finish?: (resultText: string) => Promise<string>;
  /** Back tests side by side (N868); 1 when absent. */
  slots?: number;
  /**
   * The engine's code commit now, recorded as ran_commit. Read at every claim (N836): each run
   * is a new process from the checkout as it stands, which can move while the companion runs.
   */
  engineCommit: () => string | null;
  /** The commit the companion itself started from; sent beside the engine's when they differ. */
  commit: string | null;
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
  /** N1003: an hourly back test, counted toward STUDIO_HOURLY_MAX_PARALLEL. */
  hourly: boolean;
}

const defaultEvery = (ms: number, fn: () => void) => {
  const timer = setInterval(fn, ms);
  return () => clearInterval(timer);
};

export class StudioBacktests {
  private readonly runs = new Map<string, Current>();
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly slots: number;
  /** The claiming under way, so the job's pass and a run that just ended never claim at once. */
  private filling: Promise<Record<string, unknown>> | undefined;
  private closing = false;
  /** What the last run ended as, for the job's status line. */
  last: { runId: string; outcome: string } | undefined;

  constructor(private readonly options: StudioBacktestsOptions) {
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => undefined);
    this.slots = options.slots ?? 1;
  }

  /** The runs working now. */
  get running(): string[] {
    return [...this.runs.keys()];
  }

  /** Waits for the runs in progress to end (tests and shutdown). */
  async settle(): Promise<void> {
    await Promise.all([...this.runs.values()].map((run) => run.done));
  }

  /** One pass of the job: look at the clock, then ask for runs until every slot works. */
  pass(): Promise<Record<string, unknown>> {
    this.filling ??= this.fill().finally(() => {
      this.filling = undefined;
    });
    return this.filling;
  }

  private async fill(): Promise<Record<string, unknown>> {
    if (this.closing || this.runs.size >= this.slots) return this.runningDetail();
    if (!this.options.openStore) return { skipped: 'no market store is set up on this computer' };
    const gate = backtestClaimGate(this.now());
    if (gate.blocked) return { waiting: gate.blocked, ...this.lastDetail() };
    const store = await this.options.openStore();
    let version;
    try {
      version = await store.version();
    } finally {
      await store.close().catch(() => undefined);
    }
    if (!version) return { skipped: 'the market store has no finished version yet' };
    const claimed: string[] = [];
    let skippedRuns = 0;
    let hourlyWaiting = 0;
    const handedBackHourly = new Set<string>();
    const detail = () => ({
      claimed,
      ...this.runningDetail(),
      ...(skippedRuns > 0 ? { skippedRuns } : {}),
      ...(gate.shortOnly ? { shortOnly: true } : {}),
      ...(this.hourlyRunning() >= STUDIO_HOURLY_MAX_PARALLEL
        ? { hourlyFull: STUDIO_HOURLY_MAX_PARALLEL }
        : {}),
      ...(hourlyWaiting > 0 ? { hourlyWaiting } : {}),
    });
    for (;;) {
      if (this.closing || this.runs.size >= this.slots) break;
      const asked = backtestClaimGate(this.now());
      if (asked.blocked) break;
      // N1003: with STUDIO_HOURLY_MAX_PARALLEL hourly runs working, only short runs are claimed
      // until one ends, and a short one that is hourly too is handed back (below); the others
      // wait in the queue, marked as the afternoon's are.
      const hourlyFull = this.hourlyRunning() >= STUDIO_HOURLY_MAX_PARALLEL;
      let answer: BacktestClaimAnswer;
      try {
        const engine = this.options.engineCommit();
        answer = await this.options.cloud.ask<BacktestClaimAnswer>('backtest_claim', {
          commit: engine,
          ...(this.options.commit && this.options.commit !== engine
            ? { runnerCommit: this.options.commit }
            : {}),
          store: version,
          // N947: near the afternoon outlook runs, only short back tests; N1003: likewise while
          // the hourly runs are at their limit.
          ...(asked.shortOnly || hourlyFull ? { shortOnly: true } : {}),
        });
      } catch (error) {
        // Only the research producer's companion is answered (O217).
        if (error instanceof CompanionApiError && error.code === 'not_producer')
          return { skipped: 'not the research producer' };
        throw error;
      }
      skippedRuns += answer.skipped.length;
      if (!answer.run) break;
      const { runId } = answer.run;
      // The answer can take a while (the worker builds the package); a window may be near now,
      // a run asked for without `shortOnly` may now fall in the short-only stretch, or the
      // companion may be stopping.
      const now = backtestClaimGate(this.now());
      const late =
        now.blocked ??
        (now.shortOnly && !asked.shortOnly
          ? 'only short back tests near the outlook runs'
          : undefined);
      if (late || this.closing) {
        await this.options.client.backtestRelease(runId, late ? 'outlook_window' : 'stopping');
        return { ...detail(), handedBack: runId, ...(late ? { waiting: late } : {}) };
      }
      // N1003: at the limit, an hourly run waits: handed back, marked, and passed over by the
      // short-only claims until one of the hourly runs ends.
      if (this.hourlyRunning() >= STUDIO_HOURLY_MAX_PARALLEL && isHourly(answer.run.package)) {
        await this.options.client.backtestRelease(runId, 'hourly_limit');
        hourlyWaiting += 1;
        // A cloud that doesn't mark it yet would hand the same run back at once: stop asking.
        if (handedBackHourly.has(runId)) break;
        handedBackHourly.add(runId);
        continue;
      }
      this.start(runId, answer.run.package);
      claimed.push(runId);
    }
    return detail();
  }

  /** The heartbeat of every run in progress. */
  async tick(): Promise<void> {
    await Promise.all([...this.runs.values()].map((run) => this.beat(run)));
  }

  /**
   * One run's heartbeat: stops it when an outlook window opens, else renews the lease with the
   * progress, and stops it when a cancel was asked or the lease is gone.
   */
  private async beat(run: Current): Promise<void> {
    if (run.stopped) return;
    const open = backtestQuietAt(this.now());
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

  /** Stops the runs in progress and hands them back to the queue (the companion is stopping). */
  async shutdown(): Promise<void> {
    this.closing = true;
    await Promise.all(
      [...this.runs.values()]
        .filter((run) => !run.stopped)
        .map((run) => this.stop(run, 'stopping')),
    );
    await this.settle();
    // A claim still under way hands its run back too.
    await this.filling?.catch(() => undefined);
  }

  /** N1003: the hourly runs working now. */
  private hourlyRunning(): number {
    let n = 0;
    for (const run of this.runs.values()) if (run.hourly && !run.stopped) n++;
    return n;
  }

  private runningDetail(): Record<string, unknown> {
    return this.runs.size > 0 ? { running: this.running } : this.lastDetail();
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
      hourly: isHourly(packageText),
    };
    this.runs.set(runId, run);
    const stopTimer = (this.options.every ?? defaultEvery)(HEARTBEAT_EVERY_MS, () => {
      void this.beat(run);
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
          const result = this.options.finish
            ? await this.options.finish(outcome.result)
            : outcome.result;
          const saved = await this.options.client.backtestComplete(runId, result, outcome.store);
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
        this.runs.delete(runId);
        // The slot is free: the next waiting run starts now, not at the job's next pass.
        if (!run.stopped || run.stopped === 'canceled')
          void this.pass().catch((error: unknown) =>
            this.log(`back tests: could not claim the next one: ${(error as Error).message}`),
          );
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

/**
 * N1003: whether a run's package counts toward the two hourly runs: it reads an hourly series
 * (mixed with finer ones too) or belongs to a sealed research family. A package it can't read
 * does not: the run itself then fails at once with the reason.
 */
function isHourly(packageText: string): boolean {
  try {
    const pkg = decodeWorkPackage(packageText);
    return countsTowardHourlyLimit(pkg.plans, pkg.definition);
  } catch {
    return false;
  }
}
