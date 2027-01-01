import {
  LAB_FIRST_WIN_KINDS,
  LabObjective,
  LabRunSpec,
  LabRunResultPush,
  LabLockboxTask,
  type LabSavedEventTask,
  LabLockboxFigures,
  LabLockboxResultPush,
  type LabCandidate,
  labResultLine,
  LabRunStatePush,
  type LabEventRunResult,
  type LabRunResult,
  LabMlSummary,
  LabSavedEventDefinition,
  LabStatusPush,
  isLabEventResult,
  labEventFamily,
  type LabRunStage,
  type LabRunStatus,
} from '@tm/domain';
import { sql } from 'drizzle-orm';
import { evaluateRules } from './alert-rules';
import type { Database, Transaction } from './client';

/**
 * Pattern Lab (requirements v0.1, N740, ADR 0205): the cloud side. The ML
 * host pushes artifacts outbound (A2); the worker applies them here; the
 * Pattern Lab page reads only what is stored, so it works with the host
 * asleep (A4). Which paired companion is the ML host is one row (`lab_host`,
 * A3): its pushes are accepted, any other computer's are refused.
 */

type Db = Database | Transaction;

/** Refused, with the reason the companion is shown. */
export class LabRefused extends Error {}

/**
 * Applies a status push (in the worker's Core transaction `core`, writing the
 * artifact to the Research Store). The first host to push claims `lab_host`.
 */
export async function applyLabStatus(
  core: Transaction,
  research: Database,
  input: {
    connectionId: string;
    source: string;
    payload: unknown;
    /** The producer the push is applied as; its admin rule on the feature store's rows is judged (N762). */
    userId?: string;
  },
): Promise<Record<string, unknown>> {
  // The daily summary is stored as its own artifact (storeMlSummary), not inside each status row.
  const { mlSummary: rawSummary, ...status } = LabStatusPush.parse(input.payload);
  const [host] = await core.execute<{ connection_id: string | null }>(
    sql`select connection_id::text from lab_host where id = 1 for update`,
  );
  if (!host || host.connection_id === null) {
    await core.execute(sql`
      insert into lab_host (id, connection_id, chosen_at, chosen_by)
      values (1, ${input.connectionId}::uuid, now(), null)
      on conflict (id) do update set connection_id = excluded.connection_id,
        chosen_at = excluded.chosen_at, chosen_by = null`);
  } else if (host.connection_id !== input.connectionId) {
    throw new LabRefused(
      'Another computer is the ML host. Choose this one in Patterns › Discovery › Advanced to move the host here.',
    );
  }
  const [row] = await research.execute<{ id: string }>(sql`
    insert into lab_artifact (kind, connection_id, source, made_at, payload)
    values ('status', ${input.connectionId}::uuid, ${input.source}, ${status.madeAt}::timestamptz,
      ${JSON.stringify(status)}::text::jsonb)
    returning id::text`);
  const summary = await storeMlSummary(research, input.connectionId, input.source, rawSummary);
  const ml = status.mlStore;
  let mlRule: string | undefined;
  if (input.userId && ml?.ok && ml.through && ml.rowDropPct !== null) {
    const judged = await evaluateRules(
      core,
      {
        userId: input.userId,
        scope: 'system',
        subjectId: LAB_ML_STORE_SUBJECT,
        label: `ML feature store ${ml.version}`,
        link: '/pattern-lab/discovery',
        readings: { ml_rows_drop_pct: ml.rowDropPct.toFixed(2) },
        detail:
          `${(ml.rowsLastDay ?? 0).toLocaleString('en-US')} rows on ${ml.through} against ` +
          `${(ml.rowsDayBefore ?? 0).toLocaleString('en-US')} the session before.`,
      },
      'lab_status',
      new Date(),
      { onlySupplied: true },
    );
    mlRule = judged.map((j) => j.band).join(',') || undefined;
  }
  return {
    artifact: row?.id,
    madeAt: status.madeAt,
    claimedHost: !host?.connection_id,
    ...(mlRule ? { mlRowsRule: mlRule } : {}),
    ...(summary ? { mlSummary: summary } : {}),
  };
}

/**
 * The daily summary riding on a status push (UI spec v1 §8, N791, ADR 0213), checked apart
 * from the status: a summary that fails its check is left out and noted, never refusing the
 * status. One artifact per (session, content): the host repeats the same summary on every
 * pass, and only a new session or a rebuilt store adds a row.
 */
async function storeMlSummary(
  research: Database,
  connectionId: string,
  source: string,
  raw: unknown,
): Promise<string | undefined> {
  if (raw === undefined || raw === null) return undefined;
  const parsed = LabMlSummary.safeParse(raw);
  if (!parsed.success) return 'refused';
  const summary = parsed.data;
  const text = JSON.stringify(summary);
  const [same] = await research.execute<{ id: string }>(sql`
    select id::text from lab_artifact
     where kind = 'ml_summary' and payload->>'asOf' = ${summary.asOf} and payload = ${text}::text::jsonb
     limit 1`);
  if (same) return 'unchanged';
  await research.execute(sql`
    insert into lab_artifact (kind, connection_id, source, made_at, payload)
    values ('ml_summary', ${connectionId}::uuid, ${source}, now(), ${text}::text::jsonb)`);
  return 'stored';
}

export interface LabMlSummaryArtifact {
  id: string;
  receivedAt: string;
  summary: LabMlSummary;
}

/** The newest daily summary (latest session, then latest received), or undefined. */
export async function latestMlSummary(research: Db): Promise<LabMlSummaryArtifact | undefined> {
  const rows = await research.execute<{
    id: string;
    received_at: Date | string;
    payload: unknown;
  }>(sql`
    select id::text, received_at, payload from lab_artifact
     where kind = 'ml_summary' order by payload->>'asOf' desc, received_at desc limit 1`);
  const r = rows[0];
  if (!r) return undefined;
  const parsed = LabMlSummary.safeParse(r.payload);
  if (!parsed.success) return undefined;
  return { id: r.id, receivedAt: new Date(r.received_at).toISOString(), summary: parsed.data };
}

/** The subject of the admin's "ML feature store rows dropped" rule: the store itself (N762). */
export const LAB_ML_STORE_SUBJECT = '00000000-0000-4000-8000-00000000c0a1';

export interface LabStatusArtifact {
  id: string;
  source: string;
  madeAt: string;
  receivedAt: string;
  status: LabStatusPush;
}

/** The newest status the host pushed, or undefined before the first. */
export async function latestLabStatus(research: Db): Promise<LabStatusArtifact | undefined> {
  const rows = await research.execute<{
    id: string;
    source: string;
    made_at: Date | string;
    received_at: Date | string;
    payload: unknown;
  }>(sql`
    select id::text, source, made_at, received_at, payload from lab_artifact
     where kind = 'status' order by made_at desc, received_at desc limit 1`);
  const r = rows[0];
  if (!r) return undefined;
  const parsed = LabStatusPush.safeParse(r.payload);
  if (!parsed.success) return undefined;
  return {
    id: r.id,
    source: r.source,
    madeAt: new Date(r.made_at).toISOString(),
    receivedAt: new Date(r.received_at).toISOString(),
    status: parsed.data,
  };
}

/** How many status pushes the cloud holds (the advanced layer shows it). */
export async function labArtifactCount(research: Db): Promise<number> {
  const rows = await research.execute<{ n: number }>(
    sql`select count(*)::int as n from lab_artifact`,
  );
  return rows[0]?.n ?? 0;
}

export interface LabHostCandidate {
  connectionId: string;
  version: string;
  platform: string;
  seenAt: string;
  lastPushAt: string | null;
  /** Whether `lab_host` names this one. */
  chosen: boolean;
}

/**
 * The research producer's paired companions, with which one is the ML host.
 * Read through a SECURITY DEFINER function, as every member's page may ask.
 */
export async function labHostCandidates(
  db: Db,
  producerUserId: string | null,
): Promise<LabHostCandidate[]> {
  if (!producerUserId) return [];
  const rows = await db.execute<{
    connection_id: string;
    version: string;
    platform: string;
    seen_at: Date | string;
    last_push_at: Date | string | null;
    chosen: boolean;
  }>(sql`select * from lab_host_candidates(${producerUserId}::uuid)`);
  return rows.map((r) => ({
    connectionId: r.connection_id,
    version: r.version,
    platform: r.platform,
    seenAt: new Date(r.seen_at).toISOString(),
    lastPushAt: r.last_push_at ? new Date(r.last_push_at).toISOString() : null,
    chosen: r.chosen,
  }));
}

/**
 * Makes one of the producer's paired companions the ML host (§9 M1: the one
 * setting a move to another computer flips). The function refuses a
 * connection that is not the producer's live companion pairing.
 */
export async function chooseLabHost(
  db: Db,
  input: { producerUserId: string; connectionId: string; byUserId: string },
): Promise<void> {
  await db.execute(
    sql`select lab_choose_host(${input.producerUserId}::uuid, ${input.connectionId}::uuid, ${input.byUserId}::uuid)`,
  );
}

/* ---------- Discovery runs (P1, N744, ADR 0208) ---------- */

export interface LabRunRow {
  id: string;
  runNo: number;
  objectiveId: string;
  objective: LabObjective;
  lockbox: { from: string; to: string; committedAt: string };
  requestedBy: string | null;
  requestedAt: string;
  seed: number;
  trialCap: number;
  maxConditions: number;
  status: LabRunStatus;
  stage: LabRunStage | null;
  progress: { done: number; total: number } | null;
  message: string | null;
  error: string | null;
  hostConnectionId: string | null;
  receivedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  stateAt: string | null;
  /** The finished run this one repeats as a benchmark (N807); null for a discovery run. */
  benchmarkOf: { id: string; runNo: number } | null;
}

const iso = (v: Date | string | null): string | null => (v ? new Date(v).toISOString() : null);
const dayText = (v: Date | string): string =>
  typeof v === 'string' ? v.slice(0, 10) : v.toISOString().slice(0, 10);

type RunDbRow = {
  id: string;
  run_no: number;
  objective_id: string;
  definition: unknown;
  lockbox_from: Date | string;
  lockbox_to: Date | string;
  committed_at: Date | string;
  requested_by: string | null;
  requested_at: Date | string;
  seed: number;
  trial_cap: number;
  max_conditions: number;
  status: string;
  stage: string | null;
  progress: unknown;
  message: string | null;
  error: string | null;
  host_connection_id: string | null;
  received_at: Date | string | null;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  state_at: Date | string | null;
  benchmark_of: string | null;
  benchmark_of_no: number | null;
};

const RUN_COLUMNS = sql`r.id::text, r.run_no, r.objective_id::text, o.definition,
  o.lockbox_from::text, o.lockbox_to::text, o.committed_at, r.requested_by::text,
  r.requested_at, r.seed, r.trial_cap, r.max_conditions, r.status, r.stage, r.progress,
  r.message, r.error, r.host_connection_id::text, r.received_at, r.started_at,
  r.finished_at, r.state_at, r.benchmark_of::text,
  (select b.run_no from lab_run b where b.id = r.benchmark_of) as benchmark_of_no`;

function toRun(r: RunDbRow): LabRunRow | undefined {
  const objective = LabObjective.safeParse(r.definition);
  if (!objective.success) return undefined;
  const progress =
    r.progress && typeof r.progress === 'object'
      ? (r.progress as { done: number; total: number })
      : null;
  return {
    id: r.id,
    runNo: r.run_no,
    objectiveId: r.objective_id,
    objective: objective.data,
    lockbox: {
      from: dayText(r.lockbox_from),
      to: dayText(r.lockbox_to),
      committedAt: new Date(r.committed_at).toISOString(),
    },
    requestedBy: r.requested_by,
    requestedAt: new Date(r.requested_at).toISOString(),
    seed: r.seed,
    trialCap: r.trial_cap,
    maxConditions: r.max_conditions,
    status: r.status as LabRunStatus,
    stage: (r.stage as LabRunStage | null) ?? null,
    progress,
    message: r.message,
    error: r.error,
    hostConnectionId: r.host_connection_id,
    receivedAt: iso(r.received_at),
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
    stateAt: iso(r.state_at),
    benchmarkOf:
      r.benchmark_of && r.benchmark_of_no !== null
        ? { id: r.benchmark_of, runNo: r.benchmark_of_no }
        : null,
  };
}

/**
 * An admin asks for a run: the objective and its lockbox are committed (the
 * server stamps the time) and the run is queued, in one database function
 * that checks again that the caller is an admin (O318).
 */
export async function requestLabRun(
  tx: Transaction,
  input: {
    objective: LabObjective;
    lockbox: { from: string; to: string };
    seed: number;
    trialCap: number;
    maxConditions: number;
  },
): Promise<{ runId: string; runNo: number; objectiveId: string; committedAt: string }> {
  const o = LabObjective.parse(input.objective);
  const rows = await tx.execute<{
    run_id: string;
    run_no: number;
    objective_id: string;
    committed_at: Date | string;
  }>(sql`select run_id::text, run_no, objective_id::text, committed_at from lab_request_run(
      ${JSON.stringify(o)}::text::jsonb, ${o.searchFrom}::date, ${o.searchTo}::date,
      ${input.lockbox.from}::date, ${input.lockbox.to}::date,
      ${input.seed}::integer, ${input.trialCap}::integer, ${input.maxConditions}::smallint)`);
  const r = rows[0];
  if (!r) throw new Error('The run was not stored');
  return {
    runId: r.run_id,
    runNo: r.run_no,
    objectiveId: r.objective_id,
    committedAt: new Date(r.committed_at).toISOString(),
  };
}

/**
 * An admin repeats a finished discovery run to time or check the ML host (N807, ADR 0220):
 * the same objective, seed and search size, never counted as a discovery attempt.
 */
export async function requestLabBenchmark(
  tx: Transaction,
  runId: string,
): Promise<{ runId: string; runNo: number }> {
  const rows = await tx.execute<{ run_id: string; run_no: number }>(
    sql`select run_id::text, run_no from lab_request_benchmark(${runId}::uuid)`,
  );
  const r = rows[0];
  if (!r) throw new Error('The benchmark was not stored');
  return { runId: r.run_id, runNo: r.run_no };
}

/** An admin cancels a run that hasn't finished; false when there was nothing to cancel. */
export async function cancelLabRun(tx: Transaction, runId: string): Promise<boolean> {
  const rows = await tx.execute<{ ok: boolean }>(sql`select lab_cancel_run(${runId}::uuid) as ok`);
  return rows[0]?.ok ?? false;
}

/** The newest runs first, for the Pattern Lab page. */
export async function listLabRuns(db: Db, limit = 50): Promise<LabRunRow[]> {
  const rows = await db.execute<RunDbRow>(sql`
    select ${RUN_COLUMNS} from lab_run r join lab_objective o on o.id = r.objective_id
     order by r.run_no desc limit ${limit}`);
  return rows.flatMap((r) => toRun(r) ?? []);
}

export async function labRunByNo(db: Db, runNo: number): Promise<LabRunRow | undefined> {
  const rows = await db.execute<RunDbRow>(sql`
    select ${RUN_COLUMNS} from lab_run r join lab_objective o on o.id = r.objective_id
     where r.run_no = ${runNo}`);
  return rows[0] ? toRun(rows[0]) : undefined;
}

export interface LabRunsAnswer {
  /** Whether the asking computer is the ML host; only the host gets runs. */
  host: boolean;
  /** Runs waiting for the host, oldest first. */
  runs: LabRunSpec[];
  /** Runs the host may hold that an admin cancelled since. */
  cancelled: string[];
  /** Lockbox openings waiting for the host's answer (V2, N748). */
  openings: LabLockboxTask[];
  /** Saved events, with what the host owes for each (N974); absent from older clouds. */
  events?: LabSavedEventTask[];
}

/**
 * What the ML host is handed when it asks (fetch kind `lab_runs`). Benchmarks wait until the
 * host says it knows them: an older companion would run one as a new discovery run (N807).
 */
export async function labRunsForHost(
  db: Db,
  connectionId: string,
  request: {
    benchmarks?: boolean | undefined;
    knows?:
      | { periods: string[]; sources: string[]; wins: string[]; features?: string[] | undefined }
      | undefined;
  } = {},
): Promise<LabRunsAnswer> {
  // An older companion's Zod strips fields it doesn't know, so it would run a new type of run
  // as a daily search: such runs wait for a host that says it knows them (N898).
  const knows = request.knows ?? {
    periods: ['day'],
    sources: ['search'],
    wins: [...LAB_FIRST_WIN_KINDS],
  };
  const [host] = await db.execute<{ connection_id: string | null }>(
    sql`select connection_id::text from lab_host where id = 1`,
  );
  if (!host || host.connection_id !== connectionId)
    return { host: false, runs: [], cancelled: [], openings: [] };
  const rows = await db.execute<RunDbRow>(sql`
    select ${RUN_COLUMNS} from lab_run r join lab_objective o on o.id = r.objective_id
     where r.status = 'requested'${request.benchmarks ? sql`` : sql` and r.benchmark_of is null`}
       and coalesce(o.definition->>'period', 'day') = any(${sql.param(knows.periods)}::text[])
       and coalesce(o.definition->'source'->>'kind', 'search') = any(${sql.param(knows.sources)}::text[])
       and o.definition->'win'->>'kind' = any(${sql.param(knows.wins)}::text[])
       -- An event on minute bars, or a ladder, waits for a host that knows it (N975, N976):
       -- an older one would read it as an hourly or daily event, or leave the ladder out.
       and not (o.definition->'source'->>'kind' = 'event'
                and o.definition->>'period' in ('5m', '1m')
                and not ('event-minutes' = any(${sql.param(knows.features ?? [])}::text[])))
       and not (o.definition->'source'->>'kind' = 'event'
                and coalesce((o.definition->'source'->>'ladder')::boolean, false)
                and not ('event-ladder' = any(${sql.param(knows.features ?? [])}::text[])))
       -- A fall or "either" (N980) waits for a host that knows sides: an older one tests a rise.
       and not (o.definition->'source'->>'kind' = 'event'
                and coalesce(o.definition->'source'->>'side', 'rise') <> 'rise'
                and not ('event-side' = any(${sql.param(knows.features ?? [])}::text[])))
       -- A standing across the universe (N981): an older host refuses or misreads it.
       and not (o.definition->'source'->>'kind' = 'event'
                and (o.definition->'source'->'event')::text ~ '"operator": ?"(top|bottom)_(quintile|tenth)"'
                and not ('event-cross' = any(${sql.param(knows.features ?? [])}::text[])))
       -- The calendar and earnings metrics (N981): an older host does not know them.
       and not (o.definition->'source'->>'kind' = 'event'
                and (o.definition->'source'->'event')::text ~ '"metric": ?"(trading_day_of_month|earnings_reaction)"'
                and not ('event-calendar' = any(${sql.param(knows.features ?? [])}::text[])))
     order by r.run_no limit 5`);
  const runs = rows.flatMap((r) => {
    const run = toRun(r);
    if (!run) return [];
    return [
      LabRunSpec.parse({
        id: run.id,
        runNo: run.runNo,
        objective: run.objective,
        lockbox: run.lockbox,
        seed: run.seed,
        trialCap: run.trialCap,
        maxConditions: run.maxConditions,
        requestedAt: run.requestedAt,
        ...(run.benchmarkOf ? { benchmarkOf: run.benchmarkOf } : {}),
      }),
    ];
  });
  const cancelled = await db.execute<{ id: string }>(sql`
    select id::text from lab_run
     where status = 'cancelled' and finished_at > now() - interval '7 days'
       and (host_connection_id is null or host_connection_id = ${connectionId}::uuid)
     order by run_no`);
  const opened = await db.execute<{
    id: string;
    run_id: string;
    run_no: number;
    candidate_key: string;
    candidate: unknown;
    definition: unknown;
    lockbox_from: string;
    lockbox_to: string;
  }>(sql`
    select l.id::text, l.run_id::text, r.run_no, l.candidate_key, l.candidate, o.definition,
           o.lockbox_from::text, o.lockbox_to::text
      from lab_lockbox_opening l join lab_run r on r.id = l.run_id
      join lab_objective o on o.id = r.objective_id
     where l.status = 'requested' order by l.opened_at limit 5`);
  const openings = opened.flatMap((o) => {
    const parsed = LabLockboxTask.safeParse({
      id: o.id,
      runId: o.run_id,
      runNo: o.run_no,
      candidateKey: o.candidate_key,
      atoms: (o.candidate as { atoms?: unknown } | null)?.atoms,
      objective: o.definition,
      lockbox: { from: o.lockbox_from, to: o.lockbox_to },
    });
    return parsed.success ? [parsed.data] : [];
  });
  const { labSavedEventTasks } = await import('./lab-events-saved');
  const events = await labSavedEventTasks(db);
  return { host: true, runs, cancelled: cancelled.map((r) => r.id), openings, events };
}

/**
 * Opens a finished run's lockbox for one frozen candidate (V2, N748): admins
 * only, once per candidate; the candidate is taken from the stored result,
 * never from the form.
 */
export async function openLabLockbox(
  tx: Transaction,
  input: { runId: string; candidate: LabCandidate },
): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    select lab_open_lockbox(${input.runId}::uuid, ${input.candidate.key},
      ${JSON.stringify(input.candidate)}::text::jsonb)::text as id`);
  const id = rows[0]?.id;
  if (!id) throw new Error('The lockbox could not be opened');
  return id;
}

export interface LabLockboxOpeningRow {
  id: string;
  candidateKey: string;
  openedAt: string;
  status: 'requested' | 'done' | 'failed';
  result: LabLockboxFigures | null;
  error: string | null;
  doneAt: string | null;
}

/** A run's lockbox openings, oldest first. */
export async function labLockboxOpenings(db: Db, runId: string): Promise<LabLockboxOpeningRow[]> {
  const rows = await db.execute<{
    id: string;
    candidate_key: string;
    opened_at: Date | string;
    status: 'requested' | 'done' | 'failed';
    result: unknown;
    error: string | null;
    done_at: Date | string | null;
  }>(sql`
    select id::text, candidate_key, opened_at, status, result, error, done_at
      from lab_lockbox_opening where run_id = ${runId}::uuid order by opened_at`);
  return rows.map((r) => ({
    id: r.id,
    candidateKey: r.candidate_key,
    openedAt: new Date(r.opened_at).toISOString(),
    status: r.status,
    result: r.result ? (LabLockboxFigures.safeParse(r.result).data ?? null) : null,
    error: r.error,
    doneAt: r.done_at ? new Date(r.done_at).toISOString() : null,
  }));
}

/** The host's answer to a lockbox opening, kept once (V2, N748). */
export async function applyLabLockboxResult(
  core: Transaction,
  input: { connectionId: string; payload: unknown },
): Promise<Record<string, unknown>> {
  const push = LabLockboxResultPush.parse(input.payload);
  const [host] = await core.execute<{ connection_id: string | null }>(
    sql`select connection_id::text from lab_host where id = 1`,
  );
  if (!host || host.connection_id !== input.connectionId)
    throw new LabRefused('Only the ML host can answer a lockbox opening.');
  const [row] = await core.execute<{ status: string }>(
    sql`select status from lab_lockbox_opening where id = ${push.openingId}::uuid for update`,
  );
  if (!row) throw new LabRefused('That lockbox opening does not exist.');
  if (row.status !== 'requested') return { openingId: push.openingId, ignored: true };
  await core.execute(sql`
    update lab_lockbox_opening set
      status = ${push.result ? 'done' : 'failed'},
      result = ${push.result ? JSON.stringify(push.result) : null}::text::jsonb,
      error = ${push.error}, done_at = ${push.madeAt}::timestamptz
    where id = ${push.openingId}::uuid`);
  return { openingId: push.openingId, status: push.result ? 'done' : 'failed' };
}

const ORDER: Record<string, number> = { requested: 0, received: 1, running: 2 };

/**
 * Applies a run-state push (O316: on each change). Only the ML host may move a
 * run; a run that is finished or cancelled stays as it is, and the reply says
 * so, so the host stops working on a cancelled run.
 */
export async function applyLabRunState(
  core: Transaction,
  input: { connectionId: string; payload: unknown },
): Promise<Record<string, unknown>> {
  const state = LabRunStatePush.parse(input.payload);
  const [host] = await core.execute<{ connection_id: string | null }>(
    sql`select connection_id::text from lab_host where id = 1`,
  );
  if (!host || host.connection_id !== input.connectionId)
    throw new LabRefused('Only the ML host can report on discovery runs.');
  const [run] = await core.execute<{ status: string; host_connection_id: string | null }>(
    sql`select status, host_connection_id::text from lab_run where id = ${state.runId}::uuid for update`,
  );
  if (!run) throw new LabRefused('That discovery run does not exist.');
  if (run.host_connection_id && run.host_connection_id !== input.connectionId)
    throw new LabRefused('Another computer is running this discovery run.');
  if (!(run.status in ORDER)) return { runId: state.runId, status: run.status, ignored: true };
  if (state.status !== 'failed' && (ORDER[state.status] ?? 0) < (ORDER[run.status] ?? 0))
    return { runId: state.runId, status: run.status, ignored: true };
  await core.execute(sql`
    update lab_run set
      status = ${state.status},
      stage = ${state.stage},
      progress = ${state.progress ? JSON.stringify(state.progress) : null}::text::jsonb,
      message = ${state.message},
      error = ${state.error},
      host_connection_id = ${input.connectionId}::uuid,
      received_at = coalesce(received_at, ${state.madeAt}::timestamptz),
      started_at = case when ${state.status} = 'running'
        then coalesce(started_at, ${state.madeAt}::timestamptz) else started_at end,
      finished_at = case when ${state.status} = 'failed' then ${state.madeAt}::timestamptz else finished_at end,
      state_at = ${state.madeAt}::timestamptz
    where id = ${state.runId}::uuid`);
  return { runId: state.runId, status: state.status, stage: state.stage };
}

/**
 * Applies a run's result (P1c/P1d, N747): kept as an artifact in the Research
 * Store, never rewritten, and the run marked done. Only the host that ran it
 * may send it; a result for a cancelled or finished run is ignored.
 */
export async function applyLabRunResult(
  core: Transaction,
  research: Database,
  input: { connectionId: string; source: string; payload: unknown },
): Promise<Record<string, unknown>> {
  const push = LabRunResultPush.parse(input.payload);
  const [host] = await core.execute<{ connection_id: string | null }>(
    sql`select connection_id::text from lab_host where id = 1`,
  );
  if (!host || host.connection_id !== input.connectionId)
    throw new LabRefused('Only the ML host can report on discovery runs.');
  const [run] = await core.execute<{ status: string; host_connection_id: string | null }>(
    sql`select status, host_connection_id::text from lab_run where id = ${push.runId}::uuid for update`,
  );
  if (!run) throw new LabRefused('That discovery run does not exist.');
  if (run.host_connection_id && run.host_connection_id !== input.connectionId)
    throw new LabRefused('Another computer is running this discovery run.');
  if (push.rescore) return applyLabRunRescore(research, input, push, run.status);
  if (!(run.status in ORDER)) return { runId: push.runId, status: run.status, ignored: true };
  const [row] = await research.execute<{ id: string }>(sql`
    insert into lab_artifact (kind, connection_id, source, made_at, payload)
    values ('run_result', ${input.connectionId}::uuid, ${input.source}, ${push.madeAt}::timestamptz,
      ${JSON.stringify(push)}::text::jsonb)
    returning id::text`);
  await core.execute(sql`
    update lab_run set status = 'done', stage = null, progress = null,
      message = ${labResultLine(push.result)}, error = null,
      host_connection_id = ${input.connectionId}::uuid,
      started_at = coalesce(started_at, ${push.madeAt}::timestamptz),
      finished_at = ${push.madeAt}::timestamptz, state_at = ${push.madeAt}::timestamptz
    where id = ${push.runId}::uuid`);
  const saved =
    isLabEventResult(push.result) && push.result.screen?.promising
      ? await savePromisingEvent(core, push.runId, push.result.engine)
      : undefined;
  return { runId: push.runId, status: 'done', artifact: row?.id, ...(saved ? { saved } : {}) };
}

/**
 * A re-score of a finished each-stock event run (N990): kept beside the original as another
 * result artifact, never over it, so the run page and the tally read the newest scorer version
 * while the original stays. The run itself is not touched, no event is saved and no lockbox
 * opens: it is not a new try. Refused for a run that is not done, a result that is not an event
 * run's, or a version no newer than the newest already kept; the same version again is ignored.
 */
async function applyLabRunRescore(
  research: Database,
  input: { connectionId: string; source: string },
  push: LabRunResultPush,
  status: string,
): Promise<Record<string, unknown>> {
  const version = push.rescore?.scorerVersion ?? 0;
  if (status !== 'done') throw new LabRefused('Only a finished discovery run can be re-scored.');
  if (!isLabEventResult(push.result) || push.result.screen?.scorerVersion !== version)
    throw new LabRefused('A re-score must be an event run scored by the version it names.');
  const [kept] = await research.execute<{ v: number | null }>(sql`
    select max(coalesce((payload->'result'->'screen'->>'scorerVersion')::int, 1))::int as v
      from lab_artifact where kind = 'run_result' and payload->>'runId' = ${push.runId}`);
  if (kept?.v === null || kept?.v === undefined)
    throw new LabRefused('That discovery run has no result to re-score.');
  if (version <= kept.v) return { runId: push.runId, status, ignored: true, scorerVersion: kept.v };
  const [row] = await research.execute<{ id: string }>(sql`
    insert into lab_artifact (kind, connection_id, source, made_at, payload)
    values ('run_result', ${input.connectionId}::uuid, ${input.source}, ${push.madeAt}::timestamptz,
      ${JSON.stringify(push)}::text::jsonb)
    returning id::text`);
  return { runId: push.runId, status, rescored: version, artifact: row?.id };
}

/**
 * A promising event is saved for the forward record by itself (design v2 decision 2, N983): the
 * definition comes from the run, as a save by hand does. A failure leaves the run's result in
 * place; the owner can still save it by hand.
 */
async function savePromisingEvent(
  core: Transaction,
  runId: string,
  engine: string,
): Promise<string | undefined> {
  const rows = await core.execute<RunDbRow>(sql`
    select ${RUN_COLUMNS} from lab_run r join lab_objective o on o.id = r.objective_id
     where r.id = ${runId}::uuid`);
  const run = rows[0] ? toRun(rows[0]) : undefined;
  const o = run?.objective;
  if (!run || o?.source?.kind !== 'event') return undefined;
  const period = o.period ?? 'day';
  const definition = LabSavedEventDefinition.parse({
    source: o.source,
    period,
    win: o.win,
    costs: o.costs,
    searchFrom: o.searchFrom,
    searchTo: o.searchTo,
    lockbox: { from: run.lockbox.from, to: run.lockbox.to },
  });
  try {
    return await core.transaction(async (sp) => {
      const [r] = await sp.execute<{ id: string }>(sql`
        select lab_save_promising_event(${runId}::uuid, ${labEventFamily(definition.source, period)},
          ${JSON.stringify(definition)}::text::jsonb, ${engine})::text as id`);
      return r?.id;
    });
  } catch {
    return undefined;
  }
}

export interface LabRunResultVersion {
  madeAt: string;
  receivedAt: string;
  /** The each-stock scorer's version (1 before N990), and whether it is a re-score. */
  scorerVersion: number;
  rescore: boolean;
  result: LabRunResult | LabEventRunResult;
}

/**
 * Every result kept for a run, newest first (N990): the original and any re-scores beside it.
 * The first is what the page reads; the others stay visible, labelled by their scorer version.
 */
export async function labRunResults(research: Db, runId: string): Promise<LabRunResultVersion[]> {
  const rows = await research.execute<{
    made_at: Date | string;
    received_at: Date | string;
    payload: unknown;
  }>(sql`
    select made_at, received_at, payload from lab_artifact
     where kind = 'run_result' and payload->>'runId' = ${runId}
     order by made_at desc`);
  const out: LabRunResultVersion[] = [];
  for (const r of rows) {
    const parsed = LabRunResultPush.safeParse(r.payload);
    if (!parsed.success) continue;
    const res = parsed.data.result;
    out.push({
      madeAt: new Date(r.made_at).toISOString(),
      receivedAt: new Date(r.received_at).toISOString(),
      scorerVersion: (isLabEventResult(res) && res.screen?.scorerVersion) || 1,
      rescore: !!parsed.data.rescore,
      result: res,
    });
  }
  return out;
}

/** A run's result, or undefined until the host sends it. */
export async function labRunResult(
  research: Db,
  runId: string,
): Promise<
  { madeAt: string; receivedAt: string; result: LabRunResult | LabEventRunResult } | undefined
> {
  const rows = await research.execute<{
    made_at: Date | string;
    received_at: Date | string;
    payload: unknown;
  }>(sql`
    select made_at, received_at, payload from lab_artifact
     where kind = 'run_result' and payload->>'runId' = ${runId}
     order by made_at desc limit 1`);
  const r = rows[0];
  if (!r) return undefined;
  const parsed = LabRunResultPush.safeParse(r.payload);
  if (!parsed.success) return undefined;
  return {
    madeAt: new Date(r.made_at).toISOString(),
    receivedAt: new Date(r.received_at).toISOString(),
    result: parsed.data.result,
  };
}

export interface RuleStrategyLive {
  /** The strategy's own number (e.g. S00429-SD) and id, for links. */
  number: string;
  strategyId: string;
  /** Its running (or paused) run, or null when it isn't running. */
  runtimeId: string | null;
  /** What the run's open positions are worth now (marked holdings), or null without a run. */
  exposure: number | null;
}

/**
 * The live strategies behind Pattern Lab's rule signals (UI spec v1 §3, N791), by the
 * number's S part (S00429): each one's running run and what its open positions are worth,
 * so the page can say how many of today's signals it could fund. Read in the person's own
 * tenant; a strategy they can't see is simply absent.
 */
export async function ruleStrategiesLive(
  tx: Transaction,
  numbers: readonly string[],
): Promise<Map<string, RuleStrategyLive>> {
  const out = new Map<string, RuleStrategyLive>();
  if (numbers.length === 0) return out;
  const patterns = numbers.map((n) => `${n}-%`);
  const rows = await tx.execute<{ id: string; lab_number: string; runtime_id: string | null }>(sql`
    select s.id::text, s.lab_number,
      (select r.id::text from strategy_runtime r
        where r.strategy_id = s.id and r.status in ('running', 'paused')
        order by r.started_at desc limit 1) as runtime_id
      from strategy s
     where s.lab_number like any(string_to_array(${patterns.join(',')}, ','))`);
  const { runPositions } = await import('./run-positions');
  for (const r of rows) {
    const key = r.lab_number.split('-')[0] ?? r.lab_number;
    let exposure: number | null = null;
    if (r.runtime_id) {
      const p = await runPositions(tx, r.runtime_id);
      exposure = p.lines.reduce((sum, l) => sum + Math.abs(Number(l.marketValue ?? 0)), 0);
    }
    out.set(key, { number: r.lab_number, strategyId: r.id, runtimeId: r.runtime_id, exposure });
  }
  return out;
}

/**
 * The tally line of "After an event I choose" (v3 §4.3, N970): event runs judged so far (paths
 * only, too few and step 1 runs aside) and how many would pass by chance, the sum of each run's
 * measured pass rate of shuffled copies. A ladder (N975) counts as its few tries; "either"
 * (N980) as 2, its pass rate already that of either side.
 */
export async function labEventTally(research: Db): Promise<{ tested: number; chance: number }> {
  const rows = await research.execute<{ tested: number; chance: number | null }>(sql`
    select coalesce(sum(coalesce((p->'result'->'ladder'->>'tries')::int, 1)
             * coalesce((p->'result'->'screen'->>'tries')::int, 1)), 0)::int as tested,
           coalesce(sum((p->'result'->'screen'->'control'->>'passRate')::float
             * coalesce((p->'result'->'ladder'->>'tries')::int, 1)), 0)::float as chance
      from (select distinct on (payload->>'runId') payload as p from lab_artifact
             where kind = 'run_result' and payload->'result'->>'kind' = 'event'
             order by payload->>'runId', made_at desc) x
     where p->'result' ? 'screen' and p->'result'->'verdict'->>'code' <> 'paths'`);
  return { tested: rows[0]?.tested ?? 0, chance: rows[0]?.chance ?? 0 };
}
