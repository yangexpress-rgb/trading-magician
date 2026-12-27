import type { LabRunsAnswer } from '@tm/db';
import {
  LAB_ENGINE_KNOWS,
  LabLockboxTask,
  LabRunSpec,
  type LabRunStage,
  type LabRunStatePush,
} from '@tm/domain';
import type postgres from 'postgres';
import type { CompanionClient } from './api';
import type { CloudData } from './cloud-data';
import { labNotReady, LabRunWaits } from './lab-ready';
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

/** Scores a frozen candidate on the lockbox and pushes the answer (V2, N748). */
export type LabLockboxScorer = (task: LabLockboxTask, sql: postgres.Sql) => Promise<void>;

export interface LabRunsOptions {
  now?: () => Date;
  log?: (line: string) => void;
  /** Answers lockbox openings; without one they wait for a companion that has the engine. */
  lockbox?: LabLockboxScorer;
}

/**
 * Keeps the host's runs: asks for new ones, hands cancels to a running run,
 * and starts the next one when none is running.
 */
export class LabRuns {
  private current: { id: string; abort: AbortController; done: Promise<void> } | undefined;
  /** The waiting line last sent, so it goes up once and not on every pass. */
  private toldWaiting: string | undefined;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private readonly lockbox: LabLockboxScorer | undefined;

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
  }

  async ensureSchema(): Promise<void> {
    await this.sql`CREATE SCHEMA IF NOT EXISTS lab`;
    for (const statement of LAB_RUN_SCHEMA) await this.sql.unsafe(statement);
  }

  /** The id of the run working now, if any. */
  get running(): string | undefined {
    return this.current?.id;
  }

  /** Waits for the run in progress to end (tests and shutdown). */
  async settle(): Promise<void> {
    await this.current?.done;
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
      if (this.current?.id === id) this.current.abort.abort();
    }
    // Lockbox openings are short: answered here, one pass at a time, never alongside a run.
    let lockboxes = 0;
    const waiting = this.current ? null : await labNotReady(this.sql);
    if (this.lockbox && !this.current && !waiting)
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
    let started: string | undefined;
    if (!this.current) started = await this.startNext(waiting);
    return {
      host: true,
      received,
      cancelled,
      lockboxes,
      running: this.current?.id ?? null,
      started: started ?? null,
      ...(waiting ? { waiting } : {}),
    };
  }

  private async startNext(waiting: string | null): Promise<string | undefined> {
    const [next] = await this.sql<{ id: string; spec: unknown }[]>`
      select id, spec from lab.run where status in ('received', 'running')
       order by run_no limit 1`;
    if (!next) return undefined;
    const spec = LabRunSpec.parse(next.spec);
    if (waiting) {
      await this.wait(spec, waiting);
      return undefined;
    }
    this.toldWaiting = undefined;
    const abort = new AbortController();
    const done = this.execute(spec, abort).finally(() => {
      if (this.current?.id === spec.id) this.current = undefined;
    });
    this.current = { id: spec.id, abort, done };
    return spec.id;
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

  private async execute(spec: LabRunSpec, abort: AbortController): Promise<void> {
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
    } catch (error) {
      if (error instanceof LabRunCancelled || abort.signal.aborted) {
        await this
          .sql`update lab.run set status = 'cancelled', finished_at = coalesce(finished_at, now())
          where id = ${spec.id}`;
        this.log(`lab run ${spec.runNo} cancelled`);
        return;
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
        return;
      }
      const message = (error instanceof Error ? error.message : String(error))
        .replace(/\s+/g, ' ')
        .slice(0, 480);
      await this.sql`update lab.run set status = 'failed', finished_at = now(), error = ${message}
        where id = ${spec.id}`;
      this.log(`lab run ${spec.runNo} failed: ${message}`);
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
