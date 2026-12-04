import {
  evaluateBar,
  PassBar,
  sameJson,
  STUDY_ONE_REGISTER,
  STUDY_ONE_RESULTS,
  type StudyRegisterUpload,
  type StudyResultsUpload,
} from '@tm/domain';
import { sql } from 'drizzle-orm';
import type { Database, Transaction } from './client';

/**
 * Study records (brief v0.2, N568, ADR 0156). The two uploads are applied
 * here, by the worker, in the Research Store: "register" locks the bar and
 * takes STUDY-n; "results" is refused unless the cloud's own recomputation of
 * the verdict (and of every flag the study code sent) agrees.
 */

/** Refused, with the reason the companion is shown. */
export class StudyRefused extends Error {}

type Db = Database | Transaction;

type StudyRow = {
  id: string;
  number: number;
  key: string;
  status: 'registered' | 'running' | 'completed' | 'not_run';
  registration: StudyRegisterUpload;
  bar: unknown;
};

/** The registration as locked: everything but the `running` flag. */
const locked = (r: StudyRegisterUpload) => {
  const copy: Partial<StudyRegisterUpload> = { ...r };
  delete copy.running;
  return copy;
};

export const studyLabel = (n: number) => `STUDY-${n}`;

async function studyByKey(tx: Db, key: string, lock = false): Promise<StudyRow | undefined> {
  const rows = await tx.execute<StudyRow>(sql`
    select id::text, number, key, status, registration, bar from study where key = ${key}
    ${lock ? sql`for update` : sql``}`);
  return rows[0];
}

export async function applyStudyRegister(
  research: Database,
  upload: StudyRegisterUpload,
  source: string,
): Promise<Record<string, unknown>> {
  return research.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('study_number'))`);
    const existing = await studyByKey(tx, upload.key, true);
    if (existing) {
      const label = studyLabel(existing.number);
      if (!sameJson(existing.bar, upload.bar))
        throw new StudyRefused(`${label}'s pass bar is locked; a later upload cannot change it`);
      if (!sameJson(locked(existing.registration), locked(upload)))
        throw new StudyRefused(
          `${label}'s registration is locked; a later upload cannot change it`,
        );
      if (upload.running && existing.status === 'registered') {
        await tx.execute(
          sql`update study set status = 'running', updated_at = now() where id = ${existing.id}`,
        );
        return { study: label, status: 'running' };
      }
      return { study: label, skipped: 'already registered' };
    }
    const [next] = await tx.execute<{ n: number }>(
      sql`select coalesce(max(number), 0) + 1 as n from study`,
    );
    const number = Number(next?.n ?? 1);
    const registration = locked(upload);
    await tx.execute(sql`
      insert into study (number, key, title, status, registration, bar, source)
      values (${number}, ${upload.key}, ${upload.title}, ${upload.running ? 'running' : 'registered'},
              ${JSON.stringify(registration)}::jsonb, ${JSON.stringify(upload.bar)}::jsonb, ${source})`);
    return { study: studyLabel(number), status: upload.running ? 'running' : 'registered' };
  });
}

export async function applyStudyResults(
  research: Database,
  upload: StudyResultsUpload,
  source: string,
): Promise<Record<string, unknown>> {
  return research.transaction(async (tx) => {
    const study = await studyByKey(tx, upload.key, true);
    if (!study) throw new StudyRefused(`No study ${upload.key}: send its "register" upload first`);
    const label = studyLabel(study.number);
    let verdict: 'met' | 'not_met' | null = null;
    if (upload.outcome === 'not_run') {
      if (study.status === 'completed')
        throw new StudyRefused(`${label} has results; it cannot be closed as not run`);
    } else {
      if (upload.bar !== undefined && !sameJson(upload.bar, study.bar))
        throw new StudyRefused(`${label}'s pass bar is locked; these results try to change it`);
      const bar = PassBar.parse(study.bar);
      const scopes = new Set(bar.scopes.map((s) => s.id));
      const unknown = [
        ...Object.keys(upload.actuals),
        ...upload.additions.flatMap((a) => Object.keys(a.actuals)),
      ].filter((s) => !scopes.has(s));
      if (unknown.length > 0)
        throw new StudyRefused(`${label}'s bar has no scope ${[...new Set(unknown)].join(', ')}`);
      const result = evaluateBar(bar, upload.actuals);
      if (result.verdict !== upload.verdict)
        throw new StudyRefused(
          `${label}: the study says ${words(upload.verdict)} but the cloud computes ${words(result.verdict)} from the locked bar`,
        );
      for (const [scope, flags] of Object.entries(upload.conditions ?? {})) {
        const computed = result.scopes.find((s) => s.scope === scope);
        if (!computed) throw new StudyRefused(`${label}'s bar has no scope ${scope}`);
        for (const [id, met] of Object.entries(flags)) {
          const c = computed.conditions.find((x) => x.id === id);
          if (!c) throw new StudyRefused(`${label}'s bar has no condition ${id}`);
          if ((c.state === 'met') !== met)
            throw new StudyRefused(
              `${label}: the study says ${id} at ${scope} is ${met ? 'met' : 'not met'}; the cloud computes otherwise`,
            );
        }
      }
      for (const a of upload.additions) {
        const v = evaluateBar(bar, a.actuals).verdict;
        if (v !== a.verdict)
          throw new StudyRefused(
            `${label}: "${a.label}" says ${words(a.verdict)} but the cloud computes ${words(v)}`,
          );
      }
      verdict = result.verdict;
    }
    await tx.execute(sql`
      update study_result set superseded_at = now()
      where study_id = ${study.id} and superseded_at is null`);
    await tx.execute(sql`
      insert into study_result (study_id, payload, verdict, source)
      values (${study.id}, ${JSON.stringify(upload)}::jsonb, ${verdict}, ${source})`);
    const status = upload.outcome === 'not_run' ? 'not_run' : 'completed';
    await tx.execute(
      sql`update study set status = ${status}, updated_at = now() where id = ${study.id}`,
    );
    return { study: label, status, ...(verdict ? { verdict } : {}) };
  });
}

const words = (v: 'met' | 'not_met') => (v === 'met' ? 'Bar met' : 'Bar not met');

// ---------------------------------------------------------------------------
// Reading (the app, read only)

export interface StudyListRow {
  id: string;
  number: number;
  title: string;
  status: StudyRow['status'];
  registration: StudyRegisterUpload;
  bar: unknown;
  registeredAt: Date;
  result: StudyResultsUpload | null;
}

export async function listStudies(db: Db): Promise<StudyListRow[]> {
  const rows = await db.execute<{
    id: string;
    number: number;
    title: string;
    status: StudyRow['status'];
    registration: StudyRegisterUpload;
    bar: unknown;
    registered_at: string | Date;
    payload: StudyResultsUpload | null;
  }>(sql`
    select s.id::text, s.number, s.title, s.status, s.registration, s.bar, s.registered_at,
           r.payload
    from study s
    left join study_result r on r.study_id = s.id and r.superseded_at is null
    order by s.number desc`);
  return rows.map((r) => ({
    id: r.id,
    number: Number(r.number),
    title: r.title,
    status: r.status,
    registration: r.registration,
    bar: r.bar,
    registeredAt: new Date(r.registered_at),
    result: r.payload,
  }));
}

export interface StudyDetail extends StudyListRow {
  source: string;
  resultSource: string | null;
  resultReceivedAt: Date | null;
  /** Earlier results uploads this one replaced (§6.1), oldest first. */
  superseded: { receivedAt: Date; source: string; supersededAt: Date }[];
}

export async function studyByNumber(db: Db, number: number): Promise<StudyDetail | null> {
  const [s] = await db.execute<{
    id: string;
    number: number;
    title: string;
    status: StudyRow['status'];
    registration: StudyRegisterUpload;
    bar: unknown;
    registered_at: string | Date;
    source: string;
  }>(sql`
    select id::text, number, title, status, registration, bar, registered_at, source
    from study where number = ${number}`);
  if (!s) return null;
  const results = await db.execute<{
    payload: StudyResultsUpload;
    source: string;
    received_at: string | Date;
    superseded_at: string | Date | null;
  }>(sql`
    select payload, source, received_at, superseded_at from study_result
    where study_id = ${s.id} order by received_at, id`);
  const current = results.find((r) => r.superseded_at === null) ?? null;
  return {
    id: s.id,
    number: Number(s.number),
    title: s.title,
    status: s.status,
    registration: s.registration,
    bar: s.bar,
    registeredAt: new Date(s.registered_at),
    source: s.source,
    result: current?.payload ?? null,
    resultSource: current?.source ?? null,
    resultReceivedAt: current ? new Date(current.received_at) : null,
    superseded: results
      .filter((r) => r.superseded_at !== null)
      .map((r) => ({
        receivedAt: new Date(r.received_at),
        source: r.source,
        supersededAt: new Date(r.superseded_at as string | Date),
      })),
  };
}

// ---------------------------------------------------------------------------
// The STUDY-1 backfill (brief v0.2 §7, D5)

export const STUDY_ONE_SOURCE = 'Backfill from the P2 report (brief v0.2 §7)';

/**
 * Writes STUDY-1 once, through the same checks as the two uploads (lock,
 * recomputation). Runs after migrations; a repeat does nothing.
 */
export async function backfillStudyOne(research: Database): Promise<string> {
  const existing = await studyByKey(research, STUDY_ONE_REGISTER.key);
  if (existing) return `${studyLabel(existing.number)} already recorded`;
  const reg = await applyStudyRegister(research, STUDY_ONE_REGISTER, STUDY_ONE_SOURCE);
  const res = await applyStudyResults(research, STUDY_ONE_RESULTS, STUDY_ONE_SOURCE);
  return `${String(reg.study)} recorded: ${String(res.verdict)}`;
}
