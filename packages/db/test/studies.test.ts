import { sql } from 'drizzle-orm';
import {
  evaluateBar,
  PassBar,
  STUDY_ONE_BAR,
  STUDY_ONE_REGISTER,
  STUDY_ONE_RESULTS,
  type StudyRegisterUpload,
  type StudyResultsUpload,
} from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Transaction } from '../src/client';
import { companionHello, pairCompanion } from '../src/companion';
import { CLOUD_ONLY_TABLES, RESEARCH_EXPORT_TABLES } from '../src/companion-fetch';
import { applyCompanionPushes, PUSH_SCHEMAS, queueCompanionPush } from '../src/companion-push';
import { RESEARCH_TABLES, STUDY_TABLES } from '../src/research';
import { backfillStudyOne, listStudies, STUDY_ONE_SOURCE, studyByNumber } from '../src/studies';
import { users } from '../src/schema';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * Study records (brief v0.2, N568, ADR 0156): the two companion uploads, the
 * cloud's bar lock and verdict recomputation, the STUDY-1 backfill, and the
 * study tables staying out of the companion's data move (§6.3).
 */

let t: TestDatabase;
let admin: string;
let conn: string;
let seq = 0;

const asUser = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);
const apply = () => applyCompanionPushes({ core: t.worker.db, research: t.research!.worker.db });

async function send(kind: 'study_register' | 'study_results', payload: unknown) {
  seq += 1;
  await asUser(admin, (tx) =>
    queueCompanionPush(
      tx,
      { connectionId: conn, userId: admin },
      { kind, clientKey: `${kind}:${seq}`, payload },
    ),
  );
  const [out] = await apply();
  return out!;
}

type Completed = Extract<StudyResultsUpload, { outcome: 'completed' }>;
const one = STUDY_ONE_RESULTS as Completed;

/** A second, synthetic study: one horizon (20d), a met bar, a strict threshold. */
const SYNTHETIC_BAR: PassBar = PassBar.parse({
  scopes: [{ id: '20d', label: '20 trading days' }],
  conditions: [
    {
      id: 'lift',
      label: 'Lift: hit rate above 55%',
      type: 'threshold',
      actual: 'hit_rate',
      op: '>',
      bound: 0.55,
      unit: 'pct',
    },
    { id: 'sign', label: 'Sign: mean excess return positive', type: 'direction', actual: 'excess' },
  ],
  within: 'all',
  across: 'all',
  statement: 'Both conditions at 20 days.',
});
const SYNTHETIC_REGISTER: StudyRegisterUpload = {
  ...STUDY_ONE_REGISTER,
  key: 'synthetic-met-bar',
  title: 'Synthetic study with a met bar',
  window: '2024-01-01 to 2024-12-31',
  bar: SYNTHETIC_BAR,
  priorRegistration: undefined,
};
const SYNTHETIC_RESULTS: Completed = {
  ...one,
  key: 'synthetic-met-bar',
  bar: undefined,
  verdict: 'met',
  conditions: undefined,
  actuals: { '20d': { hit_rate: 0.6, excess: 0.004 } },
  additions: [],
  conclusion: { ...one.conclusion, finding: 'The synthetic bar is met.' },
};

/** The database's own message, under drizzle's "Failed query" wrapper. */
async function dbError(query: Promise<unknown>): Promise<string> {
  try {
    await query;
  } catch (error) {
    const e = error as { message?: string; cause?: { message?: string } };
    return e.cause?.message ?? e.message ?? String(error);
  }
  return 'no error';
}

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  return row!.id;
}

beforeAll(async () => {
  t = await createTestDatabase({ research: true });
  admin = await createUser('study-admin@example.com');
  await t.owner.db.execute(sql`insert into platform_admin (user_id) values (${admin})`);
  conn = (await asUser(admin, (tx) => pairCompanion(tx, admin))).connection.id;
  await asUser(admin, (tx) =>
    companionHello(
      tx,
      { connectionId: conn, userId: admin },
      { version: '0.2.0', platform: 'darwin-arm64' },
    ),
  );
});

afterAll(async () => {
  await t?.drop();
});

describe('study records (brief v0.2 §8)', () => {
  it('check 1: backfills STUDY-1, which computes to Bar not met from the stored rows', async () => {
    expect(await backfillStudyOne(t.research!.owner.db)).toBe('STUDY-1 recorded: not_met');
    expect(await backfillStudyOne(t.research!.owner.db)).toBe('STUDY-1 already recorded');
    const s = await studyByNumber(t.research!.app.db, 1);
    expect(s?.status).toBe('completed');
    expect(s?.source).toBe(STUDY_ONE_SOURCE);
    const stored = s!.result as Completed;
    // Every §7 figure is stored exactly as the report prints it.
    expect(stored.actuals).toEqual({
      '5d': { raw_gap: 0.00056, controlled_gap: 0.00045, controlled_t: 0.4, raw_t: 0.57 },
      '10d': { raw_gap: 0.00182, controlled_gap: 0.00128, controlled_t: 0.93, raw_t: 1.44 },
    });
    const facts = stored.keyData.facts.map((f) => `${f.value} ${f.note ?? ''}`).join(' ');
    for (const figure of ['28,457', '4,706', '96.8%', '99.9%', '5 of 24', 'unknown'])
      expect(facts).toContain(figure);
    expect(stored.provenance.prs.map((p) => p.number)).toEqual([402, 403, 405, 412]);
    expect(evaluateBar(PassBar.parse(s!.bar), stored.actuals).verdict).toBe('not_met');
  });

  it('check 1: an actual edited in the stored row flips the computed verdict', async () => {
    const s = await studyByNumber(t.research!.app.db, 1);
    // A stored row is never rewritten (guard); a fixture copy with one actual edited flips.
    const edited = structuredClone(one.actuals);
    (edited['10d'] as Record<string, number>).controlled_t = 2.1;
    expect(evaluateBar(PassBar.parse(s!.bar), edited).verdict).toBe('met');
    expect(
      await dbError(t.research!.owner.db.execute(sql`update study_result set verdict = 'met'`)),
    ).toMatch(/never rewritten/);
  });

  it('check 1: refuses results whose stated verdict disagrees with the cloud', async () => {
    const out = await send('study_results', { ...one, verdict: 'met', conditions: undefined });
    expect(out.error).toMatch(/STUDY-1: the study says Bar met but the cloud computes Bar not met/);
    const flags = await send('study_results', {
      ...one,
      conditions: { '10d': { significance: true } },
    });
    expect(flags.error).toMatch(/significance at 10d is met; the cloud computes otherwise/);
  });

  it('check 2: the registration lock holds against every later upload', async () => {
    const changed = structuredClone(STUDY_ONE_BAR);
    (changed.conditions[3] as { bound: number }).bound = 1;
    const viaResults = await send('study_results', { ...one, bar: changed });
    expect(viaResults.error).toMatch(/pass bar is locked; these results try to change it/);
    const viaRegister = await send('study_register', { ...STUDY_ONE_REGISTER, bar: changed });
    expect(viaRegister.error).toMatch(/STUDY-1's pass bar is locked/);
    const reworded = await send('study_register', { ...STUDY_ONE_REGISTER, title: 'Other' });
    expect(reworded.error).toMatch(/registration is locked/);
    expect(
      await dbError(
        t.research!.owner.db.execute(sql`update study set bar = '{}'::jsonb where number = 1`),
      ),
    ).toMatch(/locked/);
  });

  it('check 2: post-registration additions are judged on their own, never merged into the bar', async () => {
    // A line whose stated verdict disagrees with the cloud's is refused.
    const wrong = await send('study_results', {
      ...one,
      additions: [{ ...one.additions[0]!, verdict: 'met' }],
    });
    expect(wrong.error).toMatch(/Close location ≥ 0.85.*says Bar met/);
    // A correct upload supersedes the earlier results; the bar is unchanged.
    const ok = await send('study_results', one);
    expect(ok.result).toEqual({ study: 'STUDY-1', status: 'completed', verdict: 'not_met' });
    const s = await studyByNumber(t.research!.app.db, 1);
    expect(s?.bar).toEqual(STUDY_ONE_BAR);
    expect((s?.bar as PassBar).conditions.map((c) => c.id)).toEqual([
      'materiality',
      'direction',
      'survival',
      'significance',
    ]);
    expect((s?.result as Completed).additions).toHaveLength(2);
    expect(s?.superseded).toHaveLength(1);
  });

  it('check 3: a synthetic study with another horizon and a met bar goes through the same path', async () => {
    const reg = await send('study_register', SYNTHETIC_REGISTER);
    expect(reg.result).toEqual({ study: 'STUDY-2', status: 'registered' });
    const res = await send('study_results', SYNTHETIC_RESULTS);
    expect(res.result).toEqual({ study: 'STUDY-2', status: 'completed', verdict: 'met' });
  });

  it('check 4: a registered study with no results has no results, not zeros', async () => {
    const reg = await send('study_register', {
      ...SYNTHETIC_REGISTER,
      key: 'registered-only',
      title: 'Registered, not yet run',
    });
    expect(reg.result).toEqual({ study: 'STUDY-3', status: 'registered' });
    const running = await send('study_register', {
      ...SYNTHETIC_REGISTER,
      key: 'registered-only',
      title: 'Registered, not yet run',
      running: true,
    });
    expect(running.result).toEqual({ study: 'STUDY-3', status: 'running' });
    const s = await studyByNumber(t.research!.app.db, 3);
    expect(s?.result).toBeNull();
    const list = await listStudies(t.research!.app.db);
    expect(list.map((r) => r.number)).toEqual([3, 2, 1]);
    expect(list[0]?.result).toBeNull();
    const early = await send('study_results', { ...SYNTHETIC_RESULTS, key: 'never-registered' });
    expect(early.error).toMatch(/send its "register" upload first/);
  });

  it('closes a study as not run, with its reason', async () => {
    await send('study_register', { ...SYNTHETIC_REGISTER, key: 'shelved', title: 'Shelved' });
    const out = await send('study_results', {
      key: 'shelved',
      outcome: 'not_run',
      reason: 'Data never arrived',
    });
    expect(out.result).toEqual({ study: 'STUDY-4', status: 'not_run' });
  });

  it('check 5: the study tables are excluded from the companion’s data move, by name', () => {
    expect(RESEARCH_TABLES).toEqual(expect.arrayContaining(['study', 'study_result']));
    expect(STUDY_TABLES).toEqual(['study', 'study_result']);
    for (const table of STUDY_TABLES) {
      expect(CLOUD_ONLY_TABLES).toContain(table);
      expect(RESEARCH_EXPORT_TABLES as readonly string[]).not.toContain(table);
    }
    // The coverage-report exclusion is the model, and still holds.
    expect(RESEARCH_EXPORT_TABLES as readonly string[]).not.toContain('factor_coverage_report');
  });

  it('accepts only the two study upload types, with their schemas', () => {
    expect(PUSH_SCHEMAS.study_register.safeParse(STUDY_ONE_REGISTER).success).toBe(true);
    expect(PUSH_SCHEMAS.study_results.safeParse(STUDY_ONE_RESULTS).success).toBe(true);
    expect(PUSH_SCHEMAS.study_results.safeParse({ ...one, verdict: 'failed' }).success).toBe(false);
  });

  it('lets the app read studies but never write them', async () => {
    expect((await listStudies(t.research!.app.db)).length).toBe(4);
    expect(
      await dbError(
        t.research!.app.db.execute(sql`update study set status = 'running' where number = 3`),
      ),
    ).toMatch(/permission denied/);
  });
});
