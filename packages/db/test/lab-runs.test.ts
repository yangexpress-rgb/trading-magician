import { sql } from 'drizzle-orm';
import {
  LAB_DEFAULT_OBJECTIVE,
  labEventFamily,
  type LabRunResult,
  type LabRunStatePush,
} from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Transaction } from '../src/client';
import { companionHello, pairCompanion } from '../src/companion';
import {
  answerCompanionFetches,
  queueCompanionFetch,
  takeCompanionFetch,
} from '../src/companion-fetch';
import { applyCompanionPushes, queueCompanionPush } from '../src/companion-push';
import {
  cancelLabRun,
  chooseLabHost,
  labRunByNo,
  labEventTally,
  labRunResult,
  labRunResults,
  labLockboxOpenings,
  openLabLockbox,
  labRunsForHost,
  listLabRuns,
  requestLabBenchmark,
  requestLabRun,
} from '../src/lab';
import { labSavedEventOf, openLabEventLockbox, saveLabEvent } from '../src/lab-events-saved';
import { users } from '../src/schema';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * Pattern Lab P1a (N744, ADR 0208): an admin's run request commits the
 * objective and lockbox with the server's time and can never be changed; only
 * the ML host is handed runs and may move them; cancels reach the host.
 */

let t: TestDatabase;
let admin: string;
let member: string;
let host: string;
let other: string;
let seq = 0;

const asUser = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);
const apply = () => applyCompanionPushes({ core: t.worker.db, research: t.research!.worker.db });

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  return row!.id;
}

async function pairAndHello(platform: string): Promise<string> {
  const conn = (await asUser(admin, (tx) => pairCompanion(tx, admin))).connection.id;
  await asUser(admin, (tx) =>
    companionHello(tx, { connectionId: conn, userId: admin }, { version: '0.5.0', platform }),
  );
  return conn;
}

async function pushState(conn: string, state: Omit<LabRunStatePush, 'madeAt'>, madeAt: string) {
  seq += 1;
  await asUser(admin, (tx) =>
    queueCompanionPush(
      tx,
      { connectionId: conn, userId: admin },
      { kind: 'lab_run_state', clientKey: `lab_run_state:${seq}`, payload: { ...state, madeAt } },
    ),
  );
  const [out] = await apply();
  return out!;
}

const request = (userId: string) =>
  asUser(userId, (tx) =>
    requestLabRun(tx, {
      objective: LAB_DEFAULT_OBJECTIVE,
      lockbox: { from: '2025-01-02', to: '2026-12-16' },
      seed: 42,
      trialCap: 50_000,
      maxConditions: 3,
    }),
  );

beforeAll(async () => {
  t = await createTestDatabase({ research: true });
  admin = await createUser('lab-runs-admin@example.com');
  member = await createUser('lab-runs-member@example.com');
  await t.owner.db.execute(sql`insert into platform_admin (user_id) values (${admin})`);
  host = await pairAndHello('darwin-arm64');
  other = await pairAndHello('darwin-arm64-studio');
  await chooseLabHost(t.app.db, { producerUserId: admin, connectionId: host, byUserId: admin });
});

afterAll(async () => {
  await t?.drop();
});

describe('Pattern Lab runs (N744)', () => {
  it('lets only an admin request a run, and commits the lockbox with the server time', async () => {
    await expect(request(member)).rejects.toThrow();
    const before = Date.now();
    const run = await request(admin);
    expect(run.runNo).toBe(1);
    expect(Date.parse(run.committedAt)).toBeGreaterThanOrEqual(before - 5_000);
    const second = await request(admin);
    expect(second.runNo).toBe(2);
    const stored = await asUser(member, (tx) => labRunByNo(tx, 1));
    expect(stored?.status).toBe('requested');
    expect(stored?.lockbox).toEqual({
      from: '2025-01-02',
      to: '2026-12-16',
      committedAt: run.committedAt,
    });
    expect(stored?.objective.win).toEqual(LAB_DEFAULT_OBJECTIVE.win);
    expect((await asUser(member, (tx) => listLabRuns(tx))).map((r) => r.runNo)).toEqual([2, 1]);
  });

  it('never changes or removes a committed objective', async () => {
    const refused = await t.owner.db
      .execute(sql`update lab_objective set lockbox_to = '2026-12-01'`)
      .catch((e: { cause?: { message?: string } }) => e.cause?.message);
    expect(refused).toMatch(/never changed or removed/);
    await expect(t.owner.db.execute(sql`delete from lab_objective`)).rejects.toThrow();
    // A lockbox that overlaps the search is refused outright.
    await expect(
      asUser(admin, (tx) =>
        requestLabRun(tx, {
          objective: LAB_DEFAULT_OBJECTIVE,
          lockbox: { from: '2024-06-03', to: '2026-12-16' },
          seed: 1,
          trialCap: 10,
          maxConditions: 3,
        }),
      ),
    ).rejects.toThrow();
  });

  it('hands runs to the ML host only, through the fetch queue', async () => {
    expect((await labRunsForHost(t.worker.db, other)).host).toBe(false);
    const answer = await labRunsForHost(t.worker.db, host);
    expect(answer.host).toBe(true);
    expect(answer.runs.map((r) => r.runNo)).toEqual([1, 2]);
    expect(answer.runs[0]?.lockbox.from).toBe('2025-01-02');

    const queued = await asUser(admin, (tx) =>
      queueCompanionFetch(tx, { connectionId: host, userId: admin }, 'lab_runs', {}),
    );
    await answerCompanionFetches({
      core: t.worker.db,
      answer: (async (
        kind: string,
        _req: unknown,
        _user: string,
        ctx?: { connectionId: string },
      ) => (kind === 'lab_runs' ? labRunsForHost(t.worker.db, ctx!.connectionId) : null)) as never,
    });
    const state = await asUser(admin, (tx) => takeCompanionFetch(tx, host, queued.id));
    expect(state?.status).toBe('done');
    expect((state as { answer: { runs: unknown[] } }).answer.runs).toHaveLength(2);
  });

  it('moves a run only from the ML host and never backwards', async () => {
    const run = (await asUser(admin, (tx) => labRunByNo(tx, 1)))!;
    const refused = await pushState(
      other,
      {
        runId: run.id,
        status: 'received',
        stage: null,
        progress: null,
        message: null,
        error: null,
      },
      '2026-12-17T05:00:00.000Z',
    );
    expect(refused.error).toMatch(/Only the ML host/);

    const ok = await pushState(
      host,
      {
        runId: run.id,
        status: 'received',
        stage: null,
        progress: null,
        message: null,
        error: null,
      },
      '2026-12-17T05:00:00.000Z',
    );
    expect(ok.error).toBeUndefined();
    await pushState(
      host,
      {
        runId: run.id,
        status: 'running',
        stage: 'searching',
        progress: { done: 1200, total: 50_000 },
        message: null,
        error: null,
      },
      '2026-12-17T05:10:00.000Z',
    );
    const late = await pushState(
      host,
      {
        runId: run.id,
        status: 'received',
        stage: null,
        progress: null,
        message: null,
        error: null,
      },
      '2026-12-17T05:11:00.000Z',
    );
    expect(late.result).toMatchObject({ ignored: true });
    const now = (await asUser(member, (tx) => labRunByNo(tx, 1)))!;
    expect(now.status).toBe('running');
    expect(now.stage).toBe('searching');
    expect(now.progress).toEqual({ done: 1200, total: 50_000 });
    expect(now.receivedAt).toBe('2026-12-17T05:00:00.000Z');
    expect(now.startedAt).toBe('2026-12-17T05:10:00.000Z');
    expect(now.hostConnectionId).toBe(host);
    // The host is no longer handed a run it has.
    expect((await labRunsForHost(t.worker.db, host)).runs.map((r) => r.runNo)).toEqual([2]);
  });

  it('lets an admin cancel, tells the host, and ignores the host after that', async () => {
    const run = (await asUser(admin, (tx) => labRunByNo(tx, 1)))!;
    expect(await asUser(member, (tx) => cancelLabRun(tx, run.id)).catch(() => 'refused')).toBe(
      'refused',
    );
    expect(await asUser(admin, (tx) => cancelLabRun(tx, run.id))).toBe(true);
    expect(await asUser(admin, (tx) => cancelLabRun(tx, run.id))).toBe(false);
    expect((await labRunsForHost(t.worker.db, host)).cancelled).toEqual([run.id]);
    const after = await pushState(
      host,
      {
        runId: run.id,
        status: 'failed',
        stage: 'searching',
        progress: null,
        message: null,
        error: 'x',
      },
      '2026-12-17T05:20:00.000Z',
    );
    expect(after.result).toMatchObject({ ignored: true, status: 'cancelled' });
  });

  it('records a failure with its reason', async () => {
    const run = (await asUser(admin, (tx) => labRunByNo(tx, 2)))!;
    await pushState(
      host,
      {
        runId: run.id,
        status: 'failed',
        stage: 'preparing',
        progress: null,
        message: null,
        error: "The discovery engine isn't installed on this computer yet",
      },
      '2026-12-17T05:30:00.000Z',
    );
    const failed = (await asUser(member, (tx) => labRunByNo(tx, 2)))!;
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatch(/isn't installed/);
    expect(failed.finishedAt).toBe('2026-12-17T05:30:00.000Z');
  });

  it('keeps the host’s result as an artifact and marks the run done (N747)', async () => {
    const { runId } = await request(admin);
    const result = sampleResult(runId);
    const push = async (conn: string, madeAt: string) => {
      seq += 1;
      await asUser(admin, (tx) =>
        queueCompanionPush(
          tx,
          { connectionId: conn, userId: admin },
          {
            kind: 'lab_run_result',
            clientKey: `lab_run_result:${seq}`,
            payload: { runId, madeAt, result },
          },
        ),
      );
      const [out] = await apply();
      return out!;
    };
    expect((await push(other, '2026-12-17T06:00:00.000Z')).error).toMatch(/Only the ML host/);
    expect(await labRunResult(t.research!.app.db, runId)).toBeUndefined();

    await push(host, '2026-12-17T06:10:00.000Z');
    const done = (await asUser(member, (tx) => listLabRuns(tx))).find((r) => r.id === runId)!;
    expect(done.status).toBe('done');
    expect(done.message).toBe('1 of 1 combinations hold up (1,200 tries).');
    expect(done.finishedAt).toBe('2026-12-17T06:10:00.000Z');
    const stored = await labRunResult(t.research!.app.db, runId);
    expect((stored?.result as LabRunResult | undefined)?.candidates[0]?.verdict.code).toBe(
      'holds_up',
    );

    // A second result for a finished run is ignored; the first stays as sent.
    const again = await push(host, '2026-12-17T06:20:00.000Z');
    expect(again.result).toMatchObject({ ignored: true });
    expect((await labRunResult(t.research!.app.db, runId))?.madeAt).toBe(
      '2026-12-17T06:10:00.000Z',
    );
  });

  it('opens the lockbox once per candidate, for admins only, and keeps the host’s answer once (N748)', async () => {
    const run = (await asUser(admin, (tx) => listLabRuns(tx))).find((r) => r.status === 'done')!;
    const stored = (await labRunResult(t.research!.app.db, run.id))!;
    const candidate = (stored.result as LabRunResult).candidates[0]!;
    await expect(
      asUser(member, (tx) => openLabLockbox(tx, { runId: run.id, candidate })),
    ).rejects.toMatchObject({ cause: { message: expect.stringMatching(/only an admin/) } });
    const openingId = await asUser(admin, (tx) => openLabLockbox(tx, { runId: run.id, candidate }));
    await expect(
      asUser(admin, (tx) => openLabLockbox(tx, { runId: run.id, candidate })),
    ).rejects.toMatchObject({ cause: { message: expect.stringMatching(/already been opened/) } });

    expect((await labRunsForHost(t.worker.db, other)).openings).toEqual([]);
    const task = (await labRunsForHost(t.worker.db, host)).openings.find(
      (o) => o.id === openingId,
    )!;
    expect(task.atoms[0]?.level).toBe(18.5);
    expect(task.lockbox.from).toBe('2025-01-02');

    const answer = async (conn: string, madeAt: string) => {
      seq += 1;
      await asUser(admin, (tx) =>
        queueCompanionPush(
          tx,
          { connectionId: conn, userId: admin },
          {
            kind: 'lab_lockbox_result',
            clientKey: `lab_lockbox_result:${seq}`,
            payload: {
              openingId,
              madeAt,
              result: {
                from: '2025-01-02',
                to: '2026-12-16',
                rows: 900,
                events: 120,
                days: 90,
                mean: 0.001,
                sharpe: 0.1,
                t: 0.95,
                hitRate: 0.52,
                years: [],
              },
              error: null,
            },
          },
        ),
      );
      const [out] = await apply();
      return out!;
    };
    expect((await answer(other, '2026-12-17T07:00:00.000Z')).error).toMatch(/Only the ML host/);
    await answer(host, '2026-12-17T07:05:00.000Z');
    const [opening] = await asUser(member, (tx) => labLockboxOpenings(tx, run.id));
    expect(opening).toMatchObject({ status: 'done', doneAt: '2026-12-17T07:05:00.000Z' });
    expect(opening?.result?.events).toBe(120);
    expect((await answer(host, '2026-12-17T07:10:00.000Z')).result).toMatchObject({
      ignored: true,
    });
    await expect(
      t.owner.db.execute(
        sql`update lab_lockbox_opening set result = '{}'::jsonb where id = ${openingId}::uuid`,
      ),
    ).rejects.toMatchObject({ cause: { message: expect.stringMatching(/never rewritten/) } });
    await expect(
      t.owner.db.execute(sql`delete from lab_lockbox_opening where id = ${openingId}::uuid`),
    ).rejects.toMatchObject({ cause: { message: expect.stringMatching(/never removed/) } });
  });

  it('repeats a finished run as a benchmark, apart from discovery and never near the lockbox (N807)', async () => {
    const runs = await asUser(admin, (tx) => listLabRuns(tx));
    const source = runs.find((r) => r.status === 'done')!;
    const failed = runs.find((r) => r.status === 'failed')!;
    const why = (message: RegExp) => ({ cause: { message: expect.stringMatching(message) } });
    await expect(asUser(member, (tx) => requestLabBenchmark(tx, source.id))).rejects.toMatchObject(
      why(/only an admin/),
    );
    await expect(asUser(admin, (tx) => requestLabBenchmark(tx, failed.id))).rejects.toMatchObject(
      why(/only a finished discovery run/),
    );

    const objectives = async () =>
      (
        await t.owner.db.execute<{ n: number }>(sql`select count(*)::int as n from lab_objective`)
      )[0]!.n;
    const before = await objectives();
    const { runId, runNo } = await asUser(admin, (tx) => requestLabBenchmark(tx, source.id));
    expect(await objectives()).toBe(before);
    const repeat = (await asUser(member, (tx) => labRunByNo(tx, runNo)))!;
    expect(repeat).toMatchObject({
      id: runId,
      status: 'requested',
      objectiveId: source.objectiveId,
      seed: source.seed,
      trialCap: source.trialCap,
      maxConditions: source.maxConditions,
      lockbox: source.lockbox,
      benchmarkOf: { id: source.id, runNo: source.runNo },
    });
    expect(source.benchmarkOf).toBeNull();
    await expect(asUser(admin, (tx) => requestLabBenchmark(tx, source.id))).rejects.toMatchObject(
      why(/already waiting or running/),
    );

    // A companion that doesn't know benchmarks is never handed one.
    const ids = async (request?: { benchmarks: boolean }) =>
      (await labRunsForHost(t.worker.db, host, request)).runs.map((r) => r.id);
    expect(await ids()).not.toContain(runId);
    const spec = (await labRunsForHost(t.worker.db, host, { benchmarks: true })).runs.find(
      (r) => r.id === runId,
    );
    expect(spec?.benchmarkOf).toEqual({ id: source.id, runNo: source.runNo });

    seq += 1;
    const result = sampleResult(runId);
    await asUser(admin, (tx) =>
      queueCompanionPush(
        tx,
        { connectionId: host, userId: admin },
        {
          kind: 'lab_run_result',
          clientKey: `lab_run_result:${seq}`,
          payload: { runId, madeAt: '2026-12-17T08:00:00.000Z', result },
        },
      ),
    );
    await apply();
    expect((await asUser(admin, (tx) => labRunByNo(tx, runNo)))?.status).toBe('done');
    await expect(
      asUser(admin, (tx) => openLabLockbox(tx, { runId, candidate: result.candidates[0]! })),
    ).rejects.toMatchObject(why(/never opens the lockbox/));
    await expect(asUser(admin, (tx) => requestLabBenchmark(tx, runId))).rejects.toMatchObject(
      why(/only a finished discovery run/),
    );
  });
});

function sampleResult(runId: string): LabRunResult {
  const s = { events: 300, days: 250, mean: 0.004, sharpe: 0.2, t: 3.2, hitRate: 0.5 };
  return {
    runId,
    engine: 'lab-engine 1',
    seed: 42,
    fingerprint: 'abc123',
    seconds: { load: 30, total: 1800 },
    folds: [2017, 2018],
    trials: {
      total: 2_400,
      search: 1_200,
      control: 1_200,
      effective: 300,
      effectiveRatio: 0.25,
      perFold: 600,
    },
    features: [
      { col: 0, column: 'rsi:2', folds: 2, meanImportance: 0.01, stable: true, oneYear: false },
    ],
    screens: [{ testYear: 2017, aucTrees: 0.55, aucLogistic: null, top: ['rsi:2'] }],
    candidates: [
      {
        key: '0:le:0.2',
        atoms: [{ col: 0, column: 'rsi:2', side: 'le', q: 0.2, level: 18.5 }],
        foldsChosen: 2,
        years: [{ year: 2017, levels: [18], ...s }],
        ...s,
        dsrRaw: 0.99,
        dsrEffective: 0.98,
        yearsPositive: 2,
        bias: {
          missingEvents: 4,
          worstExcess: -0.06,
          worstMean: 0.003,
          worstDsrEffective: 0.97,
          departedExcess: -0.001,
          averageMean: 0.0039,
        },
        verdict: { code: 'holds_up', text: 'Holds up' },
      },
    ],
    control: { candidates: 10, p95: 2.1, best: 2.3 },
    method: { days: 500, mean: 0.002, t: 2.5, controlT: 0.3 },
    dataset: { rows: 1_000, days: 500, features: 84, unpricedByYear: { '2017': 100 } },
  };
}

describe('New types of run wait for a host that knows them (N898, N899)', () => {
  it('hands a named run only to a host that names its source', async () => {
    const objective = {
      ...LAB_DEFAULT_OBJECTIVE,
      source: {
        kind: 'named' as const,
        rules: [[{ column: 'ret[n=1]', side: 'ge' as const, q: 0.9 }]],
      },
    };
    const { runId } = await asUser(admin, (tx) =>
      requestLabRun(tx, {
        objective,
        lockbox: { from: '2025-01-02', to: '2026-12-16' },
        seed: 7,
        trialCap: 50_000,
        maxConditions: 3,
      }),
    );
    const ids = async (knows?: { periods: string[]; sources: string[]; wins: string[] }) =>
      (await labRunsForHost(t.worker.db, host, { benchmarks: true, knows })).runs;
    // An older companion would drop the rules and run a daily search: it never gets the run.
    expect((await ids()).map((r) => r.id)).not.toContain(runId);
    const spec = (
      await ids({
        periods: ['day'],
        sources: ['search', 'named'],
        wins: ['triple_barrier', 'forward_return'],
      })
    ).find((r) => r.id === runId);
    expect(spec?.objective.source).toEqual(objective.source);
  });

  it('hands an event run only to a host that knows events, and keeps its count (N968)', async () => {
    const QQQ = '00000000-0000-4000-8000-00000000e001';
    const objective = {
      ...LAB_DEFAULT_OBJECTIVE,
      win: { kind: 'spike' as const, movePct: 3, bars: 10 },
      source: {
        kind: 'event' as const,
        event: {
          kind: 'group' as const,
          id: 'g',
          op: 'and' as const,
          negate: false,
          children: [
            {
              kind: 'comparison' as const,
              id: 'c',
              left: {
                kind: 'indicator' as const,
                id: 'e',
                name: 'STREAK',
                params: { direction: 'down', minPct: 0 },
                field: 'close' as const,
                offset: 0,
                instrumentId: QQQ,
                interval: '1d' as const,
                adjustment: 'split_and_dividend' as const,
                session: 'regular' as const,
              },
              operator: 'gte' as const,
              right: { kind: 'constant' as const, id: 'k', value: '3' },
            },
          ],
        },
        symbols: { [QQQ]: 'QQQ' },
        on: { kind: 'named' as const, symbol: 'QQQ' },
        watch: { kind: 'same' as const },
        count: 'first' as const,
        cooldown: 10,
      },
    };
    const { runId } = await asUser(admin, (tx) =>
      requestLabRun(tx, {
        objective,
        lockbox: { from: '2025-01-02', to: '2026-12-16' },
        seed: 7,
        trialCap: 50_000,
        maxConditions: 3,
      }),
    );
    const knows = (sources: string[]) => ({
      periods: ['day'],
      sources,
      wins: ['triple_barrier', 'forward_return', 'spike'],
    });
    const ids = async (sources: string[]) =>
      (await labRunsForHost(t.worker.db, host, { benchmarks: true, knows: knows(sources) })).runs;
    // Today's companion doesn't know events: it never gets the run.
    expect((await ids(['search', 'precursor', 'named'])).map((r) => r.id)).not.toContain(runId);
    const spec = (await ids(['search', 'precursor', 'named', 'event'])).find((r) => r.id === runId);
    expect(spec?.objective.source).toEqual(objective.source);

    // A ladder (N975) waits for a host that names it; so would an event on minute bars (N976).
    const { runId: ladderId } = await asUser(admin, (tx) =>
      requestLabRun(tx, {
        objective: { ...objective, source: { ...objective.source, ladder: true } },
        lockbox: { from: '2025-01-02', to: '2026-12-16' },
        seed: 8,
        trialCap: 50_000,
        maxConditions: 3,
      }),
    );
    const all = ['search', 'precursor', 'named', 'event'];
    expect((await ids(all)).map((r) => r.id)).not.toContain(ladderId);
    const withFeatures = await labRunsForHost(t.worker.db, host, {
      benchmarks: true,
      knows: { ...knows(all), features: ['event-minutes', 'event-ladder'] },
    });
    expect(withFeatures.runs.map((r) => r.id)).toContain(ladderId);
    expect(await asUser(admin, (tx) => cancelLabRun(tx, ladderId))).toBe(true);

    const result = {
      kind: 'event' as const,
      runId,
      engine: 'lab-event 1',
      seconds: { load: 0.4, total: 0.9 },
      count: {
        events: 41,
        apart: 41,
        years: 9,
        firstDay: '2016-01-12',
        lastDay: '2024-12-18',
        instruments: 1,
        bars: 2264,
        trueBars: 120,
        unknownBars: 0,
        minimum: { events: 30, years: 3 },
        enough: true,
      },
      list: [{ symbol: 'QQQ', day: '2016-01-12', entryDay: '2016-01-13' }],
      verdict: {
        code: 'counted' as const,
        text: 'Counted: 41 separate events in 9 years. What happened after them is worked out from the next step of the build.',
      },
      notes: [],
    };
    seq += 1;
    await asUser(admin, (tx) =>
      queueCompanionPush(
        tx,
        { connectionId: host, userId: admin },
        {
          kind: 'lab_run_result',
          clientKey: `lab_run_result:${seq}`,
          payload: { runId, madeAt: '2026-12-31T12:00:00.000Z', result },
        },
      ),
    );
    await apply();
    const done = (await asUser(member, (tx) => listLabRuns(tx))).find((r) => r.id === runId)!;
    expect(done.status).toBe('done');
    expect(done.message).toBe(result.verdict.text);
    expect((await labRunResult(t.research!.app.db, runId))?.result).toEqual(result);
    // A step 1 run (no screen) is not a try; the tally reads ladders' tries too (N975).
    expect(await labEventTally(t.research!.app.db)).toEqual({ tested: 0, chance: 0 });

    // Step 4 (N974): the event is saved once, frozen; the lockbox opens once per family at 30.
    const family = labEventFamily(objective.source, 'day');
    const definition = {
      source: objective.source,
      period: 'day' as const,
      win: objective.win,
      costs: { slippageBps: 5 },
      searchFrom: '2016-01-04',
      searchTo: '2024-12-31',
      lockbox: { from: '2025-01-02', to: '2026-12-16' },
    };
    await expect(
      asUser(member, (tx) =>
        saveLabEvent(tx, { runId, family, definition, engine: 'lab-event 3' }),
      ),
    ).rejects.toMatchObject({ cause: { message: expect.stringMatching(/only an admin/) } });
    const savedId = await asUser(admin, (tx) =>
      saveLabEvent(tx, { runId, family, definition, engine: 'lab-event 3' }),
    );
    expect(
      await asUser(admin, (tx) => saveLabEvent(tx, { runId, family, definition, engine: 'x' })),
    ).toBe(savedId);
    await expect(
      t.owner.db.execute(sql`update lab_saved_event set engine = 'x' where id = ${savedId}::uuid`),
    ).rejects.toMatchObject({ cause: { message: expect.stringMatching(/never changed/) } });

    const update = async (conn: string, madeAt: string, u: unknown) => {
      seq += 1;
      await asUser(admin, (tx) =>
        queueCompanionPush(
          tx,
          { connectionId: conn, userId: admin },
          {
            kind: 'lab_event_update',
            clientKey: `lab_event_update:${seq}`,
            payload: { savedEventId: savedId, madeAt, engine: 'lab-event 3', update: u },
          },
        ),
      );
      const [out] = await apply();
      return out!;
    };
    const task = () =>
      labRunsForHost(t.worker.db, host).then((a) => a.events?.find((e) => e.id === savedId));
    expect((await task())?.lockboxCount).toBeNull();
    expect(
      (
        await update(other, '2026-12-31T13:00:00.000Z', {
          kind: 'lockbox_count',
          events: 40,
          apart: 40,
          years: 2,
        })
      ).error,
    ).toMatch(/Only the ML host/);
    await update(host, '2026-12-31T13:00:00.000Z', {
      kind: 'lockbox_count',
      events: 12,
      apart: 12,
      years: 2,
    });
    await expect(asUser(admin, (tx) => openLabEventLockbox(tx, savedId))).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/fewer than 30/) },
    });
    await update(host, '2026-12-31T13:01:00.000Z', {
      kind: 'lockbox_count',
      events: 31,
      apart: 31,
      years: 2,
    });
    await expect(asUser(member, (tx) => openLabEventLockbox(tx, savedId))).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/only an admin/) },
    });
    const openingId = await asUser(admin, (tx) => openLabEventLockbox(tx, savedId));
    await expect(asUser(admin, (tx) => openLabEventLockbox(tx, savedId))).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/already been opened/) },
    });
    expect((await task())?.opening).toEqual({ id: openingId });
    const lockboxResult = {
      from: '2025-01-02',
      to: '2026-12-16',
      count: { ...result.count, events: 31, apart: 31, years: 2 },
      verdict: { code: 'counted' as const, text: 'Counted.' },
      yardsticks: [],
      move: 0.004,
      spikeShare: 0.2,
      engine: 'lab-event 3',
    };
    await update(host, '2026-12-31T13:05:00.000Z', {
      kind: 'lockbox_result',
      openingId,
      result: lockboxResult,
      error: null,
    });
    // An answer is kept once.
    await update(host, '2026-12-31T13:06:00.000Z', {
      kind: 'lockbox_result',
      openingId,
      result: null,
      error: 'again',
    });
    expect((await task())?.opening).toBeNull();

    await update(host, '2026-12-31T13:10:00.000Z', {
      kind: 'forward',
      from: '2026-12-17',
      to: '2026-12-30',
      rows: [{ symbol: 'QQQ', day: '2026-12-18', kind: 'seen', move: null }],
    });
    await update(host, '2026-12-31T13:11:00.000Z', {
      kind: 'forward',
      from: '2026-12-17',
      to: '2026-12-31',
      rows: [{ symbol: 'QQQ', day: '2026-12-18', kind: 'outcome', move: 0.01 }],
    });
    const view = (await asUser(member, (tx) => labSavedEventOf(tx, runId)))!;
    expect(view.lockboxCount?.events).toBe(31);
    expect(view.opening).toMatchObject({ status: 'done', events: 31, result: lockboxResult });
    expect(view.openings).toBe(1);
    expect(view.forward.rows).toMatchObject([{ day: '2026-12-18', kind: 'outcome', move: 0.01 }]);
    expect(view.forward.lastPass?.to).toBe('2026-12-31');
    expect((await task())?.forward.events).toEqual([
      { symbol: 'QQQ', day: '2026-12-18', kind: 'outcome', move: 0.01 },
    ]);
    // Both lines stay: what was first seen and the later one.
    const [n] = await t.owner.db.execute<{ n: number }>(
      sql`select count(*)::int as n from lab_event_forward where saved_event_id = ${savedId}::uuid`,
    );
    expect(n?.n).toBe(2);
  });
  it('saves a promising event run’s event by itself, as the owner who asked for it (N983)', async () => {
    const QQQ = '00000000-0000-4000-8000-00000000e001';
    const objective = {
      ...LAB_DEFAULT_OBJECTIVE,
      win: { kind: 'spike' as const, movePct: 3, bars: 5 },
      source: {
        kind: 'event' as const,
        event: {
          kind: 'group' as const,
          id: 'g',
          op: 'and' as const,
          negate: false,
          children: [
            {
              kind: 'comparison' as const,
              id: 'c',
              left: {
                kind: 'indicator' as const,
                id: 'e',
                name: 'STREAK',
                params: { direction: 'down', minPct: 0 },
                field: 'close' as const,
                offset: 0,
                instrumentId: QQQ,
                interval: '1d' as const,
                adjustment: 'split_and_dividend' as const,
                session: 'regular' as const,
              },
              operator: 'gte' as const,
              right: { kind: 'constant' as const, id: 'k', value: '4' },
            },
          ],
        },
        symbols: { [QQQ]: 'QQQ' },
        on: { kind: 'named' as const, symbol: 'QQQ' },
        watch: { kind: 'same' as const },
        count: 'first' as const,
        cooldown: 5,
      },
    };
    const { runId } = await asUser(admin, (tx) =>
      requestLabRun(tx, {
        objective,
        lockbox: { from: '2025-01-02', to: '2026-12-16' },
        seed: 9,
        trialCap: 50_000,
        maxConditions: 3,
      }),
    );
    const yard = (key: 'other' | 'matched') => ({
      key,
      words: key,
      move: 0.001,
      diff: 0.004,
      stat: 0.004,
      bar: 0.006,
      pass: false,
      barLow: -0.006,
      passFall: false,
      bar80: 0.003,
      bar20: -0.003,
      smallest: { rise: 0.006, fall: -0.006 },
      judged: true,
    });
    const screen = {
      scorer: 'series' as const,
      window: 5,
      events: 60,
      yardsticks: [yard('other'), yard('matched')],
      control: { shuffles: 1000, passRate: 0.05 },
      side: 'rise' as const,
      tries: 1,
      promising: 'rise' as const,
      numbers: { move: 0.005, spikeShare: 0.2, fall: -0.01, afterCosts: 0.004 },
      path: { event: [0], first: [0], second: [0] },
      horizons: [],
      reach: [],
      way: { winners: 10, medianBars: 3, medianFall: -0.01 },
      years: [],
      without2020: { events: 55, diff: 0.004, stat: 0.004 },
      topFiveShare: null,
    };
    const result = {
      kind: 'event' as const,
      runId,
      engine: 'lab-event 4',
      seconds: { load: 0.4, total: 0.9 },
      count: {
        events: 60,
        apart: 60,
        years: 9,
        firstDay: '2016-01-12',
        lastDay: '2024-12-18',
        instruments: 1,
        bars: 2264,
        trueBars: 120,
        unknownBars: 0,
        minimum: { events: 30, years: 3 },
        enough: true,
      },
      list: [],
      verdict: { code: 'none' as const, text: 'No difference can be seen.' },
      notes: [],
      screen,
    };
    seq += 1;
    await asUser(admin, (tx) =>
      queueCompanionPush(
        tx,
        { connectionId: host, userId: admin },
        {
          kind: 'lab_run_result',
          clientKey: `lab_run_result:${seq}`,
          payload: { runId, madeAt: '2026-12-31T23:00:00.000Z', result },
        },
      ),
    );
    await apply();
    const [row] = await t.owner.db.execute<{ saved_by: string; family: string; engine: string }>(
      sql`select saved_by::text, family, engine from lab_saved_event where run_id = ${runId}::uuid`,
    );
    expect(row).toMatchObject({
      saved_by: admin,
      family: labEventFamily(objective.source, 'day'),
      engine: 'lab-event 4',
    });
    // A save by hand later finds the same row.
    const family = labEventFamily(objective.source, 'day');
    const again = await asUser(admin, (tx) =>
      saveLabEvent(tx, {
        runId,
        family,
        definition: {
          source: objective.source,
          period: 'day',
          win: objective.win,
          costs: { slippageBps: 5 },
          searchFrom: '2016-01-04',
          searchTo: '2024-12-31',
          lockbox: { from: '2025-01-02', to: '2026-12-16' },
        },
        engine: 'x',
      }),
    );
    const [n] = await t.owner.db.execute<{ n: number }>(
      sql`select count(*)::int as n from lab_saved_event where run_id = ${runId}::uuid`,
    );
    expect(n?.n).toBe(1);
    expect(again).toBeTruthy();

    // N990: a re-score is kept beside the original, read first, and changes nothing else.
    const rescore = async (r: unknown, version: number) => {
      seq += 1;
      await asUser(admin, (tx) =>
        queueCompanionPush(
          tx,
          { connectionId: host, userId: admin },
          {
            kind: 'lab_run_result',
            clientKey: `lab_run_rescore:${seq}`,
            payload: {
              runId,
              madeAt: '2027-01-01T06:00:00.000Z',
              result: r,
              rescore: { scorerVersion: version },
            },
          },
        ),
      );
      const [out] = await apply();
      return out!;
    };
    const newer = {
      ...result,
      verdict: { code: 'none' as const, text: 'No difference can be seen (scorer v2).' },
      screen: {
        ...screen,
        scorer: 'each' as const,
        scorerVersion: 2,
        eventDays: 58,
        promising: undefined,
      },
    };
    expect((await rescore(result, 2)).error).toMatch(/scored by the version it names/);
    const ok = await rescore(newer, 2);
    expect(ok.error ?? null).toBeNull();
    const versions = await labRunResults(t.research!.app.db, runId);
    expect(versions.map((v) => [v.scorerVersion, v.rescore])).toEqual([
      [2, true],
      [1, false],
    ]);
    expect((await labRunResult(t.research!.app.db, runId))?.result).toEqual(newer);
    expect((await rescore(newer, 2)).error ?? null).toBeNull();
    expect(await labRunResults(t.research!.app.db, runId)).toHaveLength(2);
    const [still] = await t.owner.db.execute<{ status: string; n: number }>(sql`
      select r.status, (select count(*)::int from lab_saved_event where run_id = r.id) as n
        from lab_run r where r.id = ${runId}::uuid`);
    expect(still).toEqual({ status: 'done', n: 1 });
  });
});
