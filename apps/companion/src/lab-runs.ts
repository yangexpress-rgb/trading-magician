import type { LabRunsAnswer } from '@tm/db';
import {
  LAB_ENGINE_KNOWS,
  labObjectivePeriod,
  LabLockboxTask,
  LabSavedEventTask,
  type LabPeriod,
  LabRunSpec,
  type LabRunStage,
  type LabRunStatePush,
} from '@tm/domain';
import { cpus, totalmem } from 'node:os';
import type postgres from 'postgres';
import type { CompanionClient } from './api';
import type { CloudData } from './cloud-data';
import { intradayRefreshing } from './lab-intraday-refresh';
import type { LabSavedEventWorker } from './lab-event-saved';
import { labNotReady, labRunBlocked, LabRunWaits } from './lab-ready';
import { pushOnce } from './ml';

/**
 * Pattern Lab discovery runs on the ML host (P1, N744, ADR 0208). The host
 * never accepts connections (A2): every few minutes it asks the cloud for
 * runs an admin queued, keeps each one here, and works through them one at a
 * time in the background, so the companion's other jobs (and its check-ins)
 * carry on while a run takes its hour. Each change of state goes up as a
 * push (O316); an admin's cancel arrives with the next ask and stops the run.
 * While the store's features or ranks are being worked out again, a run waits
 * and its page says why (N842).
 */

export const LAB_RUN_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS lab.run (
     id text PRIMARY KEY,
     run_no integer NOT NULL,
     spec jsonb NOT NULL,
     status text NOT NULL,
     received_at timestamptz NOT NULL DEFAULT now(),
     started_at timestamptz,
     finished_at timestamptz,
     error text
   )`,
];

/** How the work in a run reports back; a cancelled run's next report throws. */
export interface LabRunReporter {
  stage(stage: LabRunStage, message?: string | null): Promise<void>;
  /** Progress within the stage: pushed at most once a minute. */
  progress(done: number, total: number, message?: string | null): Promise<void>;
  /** Aborted when an admin cancels the run. */
  signal: AbortSignal;
}

/** Does a run's work; the discovery engine (P1c) supplies the real one. */
export type LabRunExecutor = (
  spec: LabRunSpec,
  context: { sql: postgres.Sql; report: LabRunReporter },
) => Promise<void>;

export class LabRunCancelled extends Error {
  override name = 'LabRunCancelled';
}

/** Until the engine is installed, a run stops at once with this reason. */
export const noEngine: LabRunExecutor = async () => {
  throw new Error(
    "The discovery engine isn't installed on this computer yet; it arrives with the next companion update.",
  );
};

const PROGRESS_EVERY_MS = 60_000;

/** The most discovery runs a computer may be set to run side by side (N906). */
export const MAX_LAB_RUN_SLOTS = 8;
/** Side by side at most while the number is not set. */
const MAX_AUTO_LAB_SLOTS = 4;
/** What one run is given of the computer when the number is worked out. */
const CORES_PER_LAB_RUN = 4;
const MEMORY_PER_LAB_RUN_BYTES = 12 * 1024 ** 3;

/**
 * How many discovery runs work side by side (N906): the number set in the config, else a quarter
 * of the cores and one for each 12 GB of memory, whichever is fewer, from 1 to 4 (4 on the Mac
 * Studio: 18 cores, 64 GB). A search run's model step takes many cores for a few minutes; named
 * and precursor runs work mostly on one. Each run keeps its own labels and ledger rows, so runs
 * side by side change no run's result.
 */
export function labRunSlots(
  configured: number | undefined,
  machine: { cores: number; memoryBytes: number } = {
    cores: cpus().length,
    memoryBytes: totalmem(),
  },
): number {
  if (configured !== undefined) return Math.min(Math.max(1, configured), MAX_LAB_RUN_SLOTS);
  const fits = Math.min(
    Math.floor(machine.cores / CORES_PER_LAB_RUN),
    Math.floor(machine.memoryBytes / MEMORY_PER_LAB_RUN_BYTES),
  );
  return Math.min(Math.max(1, fits), MAX_AUTO_LAB_SLOTS);
}

/** Scores a frozen candidate on the lockbox and pushes the answer (V2, N748). */
export type LabLockboxScorer = (task: LabLockboxTask, sql: postgres.Sql) => Promise<void>;

export interface LabRunsOptions {
  now?: () => Date;
  log?: (line: string) => void;
  /** Answers lockbox openings; without one they wait for a companion that has the engine. */
  lockbox?: LabLockboxScorer;
  /** Runs side by side (N906); 1 when absent, as before. */
  slots?: number;
  /** Works out saved events' lockbox and forward record (N974); without one they wait. */
  savedEvents?: LabSavedEventWorker;
}

/**
 * Keeps the host's runs: asks for new ones, hands cancels to a running run,
 * and starts the next ones, in run order, while fewer than `slots` are running (N906).
 */
export class LabRuns {
  private readonly current = new Map<
    string,
    {
      abort: AbortController;
      done: Promise<void>;
      alone: boolean;
      period: LabPeriod;
      /** Labelling and loading its data (stage `preparing`): the tables must not change (N949). */
      preparing: boolean;
    }
  >();
  private slots: number;
  private stopped = false;
  /** The last refill after a run ended (tests wait on it). */
  private refilling: Promise<void> = Promise.resolve();
  /** The waiting line last sent, so it goes up once and not on every pass. */
  private toldWaiting: string | undefined;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly lockbox: LabLockboxScorer | undefined;
  private readonly savedEvents: LabSavedEventWorker | undefined;

  constructor(
    private readonly sql: postgres.Sql,
    private readonly client: CompanionClient,
    private readonly cloud: Pick<CloudData, 'ask'>,
    private readonly executor: LabRunExecutor,
    options: LabRunsOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => undefined);
    this.lockbox = options.lockbox;
    this.savedEvents = options.savedEvents;
    this.slots = Math.max(1, options.slots ?? 1);
  }

  async ensureSchema(): Promise<void> {
    await this.sql`CREATE SCHEMA IF NOT EXISTS lab`;
    for (const statement of LAB_RUN_SCHEMA) await this.sql.unsafe(statement);
  }

  /** The id of the first run working now, if any. */
  get running(): string | undefined {
    return this.current.keys().next().value;
  }

  /** The ids of every run working now, in the order they began. */
  get runningIds(): string[] {
    return [...this.current.keys()];
  }

  /**
   * Whether a run on these bars is preparing now (labelling and loading its data): the nightly
   * refresh then waits (N951). Once loaded, a run reads nothing more from the tables, so the
   * refresh goes ahead beside it (N949).
   */
  busyOn(period: LabPeriod): boolean {
    return [...this.current.values()].some((r) => r.period === period && r.preparing);
  }

  /** Waits for the runs in progress to end (tests and shutdown). */
  async settle(): Promise<void> {
    while (this.current.size > 0) {
      await Promise.all([...this.current.values()].map((r) => r.done));
      await this.refilling;
    }
    await this.refilling;
  }

  /** One pass of the job: ask, record, cancel, start. */
  async pass(): Promise<Record<string, unknown>> {
    await this.ensureSchema();
    // An older companion would run a benchmark as a new discovery run, so the cloud hands
    // benchmarks only to a host that says it knows them (N807).
    // Likewise new types of run (N898): the host names the periods, sources and wins it knows.
    const answer = await this.cloud.ask<LabRunsAnswer>('lab_runs', {
      benchmarks: true,
      knows: LAB_ENGINE_KNOWS,
    });
    if (!answer.host) return { host: false };
    let received = 0;
    for (const raw of answer.runs) {
      const spec = LabRunSpec.parse(raw);
      const inserted = await this.sql`
        insert into lab.run (id, run_no, spec, status)
        values (${spec.id}, ${spec.runNo}, ${JSON.stringify(spec)}::text::jsonb, 'received')
        on conflict (id) do nothing returning id`;
      const [row] = await this.sql<
        { status: string }[]
      >`select status from lab.run where id = ${spec.id}`;
      if (inserted.length > 0 || row?.status === 'received') {
        await this.push(spec.id, {
          status: 'received',
          stage: null,
          progress: null,
          message: null,
          error: null,
        });
        if (inserted.length > 0) received += 1;
      }
    }
    let cancelled = 0;
    for (const id of answer.cancelled) {
      const gone = await this.sql`
        update lab.run set status = 'cancelled', finished_at = now()
         where id = ${id} and status in ('received', 'running') returning id`;
      cancelled += gone.length;
      this.current.get(id)?.abort.abort();
    }
    // Lockbox openings are short: answered here, one pass at a time, never alongside a run.
    let lockboxes = 0;
    const busy = this.current.size > 0;
    // A lockbox scores a frozen candidate exactly: it waits for a finished store. A run starts
    // during an update and leaves out what the update may still change (N949).
    const unfinished = busy || !this.lockbox ? null : await labNotReady(this.sql);
    const waiting = this.current.size >= this.slots ? null : await labRunBlocked(this.sql);
    if (this.lockbox && !busy && !unfinished)
      for (const task of answer.openings ?? []) {
        const [sent] = await this.sql<{ n: number }[]>`
          select count(*)::int as n from companion.pushed
           where client_key = ${`lab_lockbox_result:${task.id}`}`;
        if ((sent?.n ?? 0) > 0) continue;
        try {
          await this.lockbox(LabLockboxTask.parse(task), this.sql);
        } catch (error) {
          // The store changed under it: nothing was answered, and the next pass asks again.
          if (!(error instanceof LabRunWaits)) throw error;
          this.log(`lab lockbox ${task.id}: ${error.message}`);
          break;
        }
        lockboxes += 1;
      }
    // Saved events (N974): like a lockbox, on a finished store and never alongside a run; one
    // piece of work a pass, so a run waiting in the queue is not held up for long.
    let savedEvent: string | null = null;
    if (
      this.savedEvents &&
      !busy &&
      !unfinished &&
      (this.lockbox || (await labNotReady(this.sql)) === null)
    )
      for (const raw of answer.events ?? []) {
        const task = LabSavedEventTask.safeParse(raw);
        if (!task.success) continue;
        try {
          const did = await this.savedEvents(task.data, this.sql);
          if (did) {
            savedEvent = `${task.data.runNo}: ${did}`;
            break;
          }
        } catch (error) {
          this.log(
            `lab saved event ${task.data.runNo}: ${error instanceof Error ? error.message : String(error)}`,
          );
          break;
        }
      }
    const started: string[] = [];
    while (this.current.size < this.slots) {
      const id = await this.startNext(waiting);
      if (!id) break;
      started.push(id);
    }
    const ids = this.runningIds;
    return {
      host: true,
      received,
      cancelled,
      lockboxes,
      ...(savedEvent ? { savedEvent } : {}),
      running: ids[0] ?? null,
      started: started[0] ?? null,
      ...(ids.length > 1 ? { alongside: ids.slice(1) } : {}),
      ...(started.length > 1 ? { alsoStarted: started.slice(1) } : {}),
      ...(waiting ? { waiting } : {}),
    };
  }

  private async startNext(waiting: string | null): Promise<string | undefined> {
    const taken = this.runningIds;
    const [next] = await this.sql<{ id: string; spec: unknown }[]>`
      select id, spec from lab.run where status in ('received', 'running')
       ${taken.length > 0 ? this.sql`and id not in ${this.sql(taken)}` : this.sql``}
       order by run_no limit 1`;
    if (!next) return undefined;
    const spec = LabRunSpec.parse(next.spec);
    // A 5-minute (N915) or 1-minute (N916) run holds tens of gigabytes of rows: it runs alone, and
    // runs after it in order wait for it, so neither starts beside the other.
    const period = labObjectivePeriod(spec.objective);
    const alone = period === '5m' || period === '1m';
    if ((alone && taken.length > 0) || [...this.current.values()].some((r) => r.alone))
      return undefined;
    // Nor on hourly, 5-minute or 1-minute tables a nightly refresh is rewriting (N951).
    const busy = waiting ?? (period === 'day' ? null : await intradayRefreshing(this.sql, period));
    if (busy) {
      await this.wait(spec, busy);
      return undefined;
    }
    this.toldWaiting = undefined;
    const abort = new AbortController();
    const entry = { abort, done: Promise.resolve(), alone, period, preparing: true };
    this.current.set(spec.id, entry);
    entry.done = this.execute(spec, abort).then(
      (ended) => {
        if (this.current.get(spec.id) === entry) this.current.delete(spec.id);
        // The next run already here starts now, not at the next pass five minutes on (N906).
        // A run sent back to wait leaves the restart to the next pass, so it can't spin.
        if (ended !== 'waits')
          this.refilling = this.refill().catch((error: unknown) => {
            this.log(`lab runs: the next run could not start: ${String(error)}`);
          });
      },
      (error: unknown) => {
        if (this.current.get(spec.id) === entry) this.current.delete(spec.id);
        throw error;
      },
    );
    return spec.id;
  }

  /**
   * N949: how many runs may work side by side from now on, as the owner set it. Runs already
   * working go on; fewer slots only start fewer new ones.
   */
  setSlots(slots: number): void {
    this.slots = Math.max(1, Math.min(4, Math.floor(slots)));
  }

  /** Fills the free slots from the runs already received, as a pass would. */
  private async refill(): Promise<void> {
    if (this.stopped || this.current.size >= this.slots) return;
    const waiting = await labRunBlocked(this.sql);
    while (!this.stopped && this.current.size < this.slots) {
      if (!(await this.startNext(waiting))) break;
    }
  }

  /** No run starts after this (tests and shutdown); runs in progress go on. */
  stop(): void {
    this.stopped = true;
  }

  /** Says on the run's page why it waits. A run that had begun stays `running` in the cloud. */
  private async wait(spec: LabRunSpec, message: string): Promise<void> {
    const told = `${spec.id}: ${message}`;
    if (this.toldWaiting === told) return;
    const [row] = await this.sql<{ begun: boolean }[]>`
      select started_at is not null as begun from lab.run where id = ${spec.id}`;
    await this.push(spec.id, {
      status: row?.begun ? 'running' : 'received',
      stage: row?.begun ? 'preparing' : null,
      progress: null,
      message,
      error: null,
    });
    this.toldWaiting = told;
    this.log(`lab run ${spec.runNo}: ${message}`);
  }

  private async execute(
    spec: LabRunSpec,
    abort: AbortController,
  ): Promise<'done' | 'cancelled' | 'waits' | 'failed'> {
    await this.sql`update lab.run set status = 'running', started_at = coalesce(started_at, now())
      where id = ${spec.id}`;
    let stage: LabRunStage = 'preparing';
    let lastProgress = 0;
    const check = () => {
      if (abort.signal.aborted) throw new LabRunCancelled('An admin cancelled the run');
    };
    const report: LabRunReporter = {
      signal: abort.signal,
      stage: async (next, message = null) => {
        check();
        stage = next;
        const entry = this.current.get(spec.id);
        if (entry) entry.preparing = next === 'preparing';
        lastProgress = 0;
        await this.push(spec.id, {
          status: 'running',
          stage,
          progress: null,
          message,
          error: null,
        });
      },
      progress: async (done, total, message = null) => {
        check();
        const t = this.now().getTime();
        if (t - lastProgress < PROGRESS_EVERY_MS && done < total) return;
        lastProgress = t;
        await this.push(spec.id, {
          status: 'running',
          stage,
          progress: { done, total },
          message,
          error: null,
        });
      },
    };
    try {
      await report.stage('preparing');
      await this.executor(spec, { sql: this.sql, report });
      await this.sql`update lab.run set status = 'done', finished_at = now() where id = ${spec.id}`;
      this.log(`lab run ${spec.runNo} finished`);
      return 'done';
    } catch (error) {
      if (error instanceof LabRunCancelled || abort.signal.aborted) {
        await this
          .sql`update lab.run set status = 'cancelled', finished_at = coalesce(finished_at, now())
          where id = ${spec.id}`;
        this.log(`lab run ${spec.runNo} cancelled`);
        return 'cancelled';
      }
      if (error instanceof LabRunWaits) {
        // The store changed as the run began to read it: a later pass starts it again.
        await this.sql`update lab.run set status = 'received'
          where id = ${spec.id} and status = 'running'`;
        try {
          await this.wait(spec, error.message);
        } catch (e) {
          this.log(`lab run ${spec.runNo}: the wait could not be reported: ${String(e)}`);
        }
        return 'waits';
      }
      const message = (error instanceof Error ? error.message : String(error))
        .replace(/\s+/g, ' ')
        .slice(0, 480);
      await this.sql`update lab.run set status = 'failed', finished_at = now(), error = ${message}
        where id = ${spec.id}`;
      this.log(`lab run ${spec.runNo} failed: ${message}`);
      // Where it failed, for the owner’s log only: the cloud keeps the message alone.
      if (error instanceof Error && error.stack)
        this.log(`lab run ${spec.runNo} stack: ${error.stack.replace(/\s+/g, ' ').slice(0, 2000)}`);
      try {
        await this.push(spec.id, {
          status: 'failed',
          stage,
          progress: null,
          message: null,
          error: message,
        });
      } catch (e) {
        this.log(`lab run ${spec.runNo}: the failure could not be reported: ${String(e)}`);
      }
      return 'failed';
    }
  }

  private async push(
    runId: string,
    state: Omit<LabRunStatePush, 'runId' | 'madeAt'>,
  ): Promise<void> {
    const madeAt = this.now().toISOString();
    const payload: LabRunStatePush = { runId, madeAt, ...state };
    const key = `lab_run_state:${runId}:${state.status}:${state.stage ?? '-'}:${state.progress?.done ?? '-'}:${madeAt}`;
    await pushOnce(this.sql, this.client, 'lab_run_state', key, payload);
  }
}
