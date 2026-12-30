import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LabRunsAnswer } from '@tm/db';
import {
  LAB_DEFAULT_OBJECTIVE,
  LAB_ENGINE_KNOWS,
  LAB_LIBRARY_VERSION,
  LabRunStatePush,
  type LabRunSpec,
} from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CompanionClient } from '../src/api';
import { localDatabase } from '../src/features';
import { LAB_SCHEMA, rankMembers } from '../src/lab';
import { INTRADAY_REFRESH_SCHEMA, intradayRefreshing, saveOwed } from '../src/lab-intraday-refresh';
import { LabRunWaits } from '../src/lab-ready';
import { LabRuns, labRunSlots, noEngine, type LabRunExecutor } from '../src/lab-runs';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * Pattern Lab runs on the ML host (P1a, N744, ADR 0208), on a real local
 * Postgres with stand-ins for the cloud: the host keeps each run it is
 * handed, reports every change, works in the background, stops on a cancel,
 * and reports a failure with its reason.
 */

const isRoot = process.getuid?.() === 0;
const port = await freePort();
const ids = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const spec = (n: number): LabRunSpec => ({
  id: ids(n),
  runNo: n,
  objective: LAB_DEFAULT_OBJECTIVE,
  lockbox: { from: '2025-01-02', to: '2026-12-16', committedAt: '2026-12-17T05:00:00.000Z' },
  seed: 7,
  trialCap: 50_000,
  maxConditions: 3,
  requestedAt: '2026-12-17T05:00:00.000Z',
});

let dir: string;
let store: LocalStore;
let answer: LabRunsAnswer;
const pushes: LabRunStatePush[] = [];
const client = {
  push: async (_kind: string, _key: string, payload: unknown) => {
    pushes.push(LabRunStatePush.parse(payload));
    return { pushId: ids(500 + pushes.length), duplicate: false };
  },
} as unknown as CompanionClient;
const asked: unknown[] = [];
const cloud = {
  ask: async <T>(_kind: string, request: unknown) => {
    asked.push(request);
    return answer as T;
  },
};

describe.skipIf(isRoot)('Pattern Lab runs on the host (N744)', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-labruns-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
    localDatabase(store.sql);
  });

  afterAll(async () => {
    await store?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('does nothing on a computer that is not the ML host', async () => {
    answer = { host: false, runs: [], cancelled: [], openings: [] };
    const runs = new LabRuns(store.sql, client, cloud, noEngine);
    expect(await runs.pass()).toEqual({ host: false });
    // It says it can repeat a run as a benchmark, so the cloud may hand it one (N807).
    expect(asked).toEqual([{ benchmarks: true, knows: LAB_ENGINE_KNOWS }]);
    expect(pushes).toHaveLength(0);
  });

  it('keeps a run, says it has it, and reports a missing engine as a failure', async () => {
    answer = { host: true, runs: [spec(1)], cancelled: [], openings: [] };
    const runs = new LabRuns(store.sql, client, cloud, noEngine);
    const out = await runs.pass();
    expect(out).toMatchObject({ host: true, received: 1, started: ids(1) });
    await runs.settle();
    expect(pushes.map((p) => [p.status, p.stage])).toEqual([
      ['received', null],
      ['running', 'preparing'],
      ['failed', 'preparing'],
    ]);
    expect(pushes.at(-1)?.error).toMatch(/isn't installed/);
    const [row] = await store.sql<
      { status: string }[]
    >`select status from lab.run where id = ${ids(1)}`;
    expect(row?.status).toBe('failed');
    // Handed the same run again (the cloud hasn't applied the push yet), it isn't run twice.
    pushes.length = 0;
    expect(await runs.pass()).toMatchObject({ received: 0, started: null });
    expect(pushes).toHaveLength(0);
  });

  it('works in the background, reports its stages and stops on a cancel', async () => {
    pushes.length = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let sawAbort = false;
    let working: () => void = () => undefined;
    const atGate = new Promise<void>((r) => {
      working = r;
    });
    const executor: LabRunExecutor = async (_spec, { report }) => {
      await report.stage('labelling');
      await report.progress(10, 100);
      working();
      await gate;
      sawAbort = report.signal.aborted;
      await report.stage('searching');
    };
    let t = Date.parse('2026-12-17T06:00:00Z');
    answer = { host: true, runs: [spec(2)], cancelled: [], openings: [] };
    const runs = new LabRuns(store.sql, client, cloud, executor, {
      now: () => new Date((t += 1_000)),
    });
    await runs.pass();
    // The pass came back while the run is still working.
    expect(runs.running).toBe(ids(2));
    // The cancel must reach a run that is working, not one a slow machine has yet to start.
    await atGate;
    answer = { host: true, runs: [], cancelled: [ids(2)], openings: [] };
    expect(await runs.pass()).toMatchObject({ cancelled: 1 });
    release();
    await runs.settle();
    expect(sawAbort).toBe(true);
    expect(pushes.map((p) => [p.status, p.stage, p.progress])).toEqual([
      ['received', null, null],
      ['running', 'preparing', null],
      ['running', 'labelling', null],
      ['running', 'labelling', { done: 10, total: 100 }],
    ]);
    const [row] = await store.sql<
      { status: string }[]
    >`select status from lab.run where id = ${ids(2)}`;
    expect(row?.status).toBe('cancelled');
    expect(runs.running).toBeUndefined();
  });

  it('runs side by side up to its slots, in run order, and starts the next as one ends (N906)', async () => {
    pushes.length = 0;
    const gates = new Map<string, () => void>();
    const began: string[] = [];
    const executor: LabRunExecutor = async (spec) => {
      began.push(spec.id);
      await new Promise<void>((r) => gates.set(spec.id, r));
    };
    answer = { host: true, runs: [spec(52), spec(50), spec(51)], cancelled: [], openings: [] };
    const runs = new LabRuns(store.sql, client, cloud, executor, { slots: 2 });
    const out = await runs.pass();
    expect(out).toMatchObject({ received: 3, running: ids(50), started: ids(50) });
    expect(out).toMatchObject({ alongside: [ids(51)], alsoStarted: [ids(51)] });
    expect(runs.runningIds).toEqual([ids(50), ids(51)]);
    await vi.waitFor(() => expect(gates.size).toBe(2));
    // Full: a pass starts nothing more.
    answer = { host: true, runs: [], cancelled: [], openings: [] };
    expect(await runs.pass()).toMatchObject({ started: null });
    // As one ends, the next already received starts at once, without waiting for a pass.
    gates.get(ids(51))?.();
    await vi.waitFor(() => expect(runs.runningIds).toEqual([ids(50), ids(52)]));
    await vi.waitFor(() => expect(gates.size).toBe(3));
    gates.get(ids(50))?.();
    gates.get(ids(52))?.();
    await runs.settle();
    expect(began).toEqual([ids(50), ids(51), ids(52)]);
    const rows = await store.sql<{ status: string }[]>`
      select status from lab.run where id in ${store.sql([ids(50), ids(51), ids(52)])}`;
    expect(rows.map((r) => r.status)).toEqual(['done', 'done', 'done']);
    expect(runs.running).toBeUndefined();
  });

  it('runs a 5-minute run alone, and the runs after it wait for it (N915)', async () => {
    pushes.length = 0;
    const gates = new Map<string, () => void>();
    const began: string[] = [];
    const executor: LabRunExecutor = async (spec) => {
      began.push(spec.id);
      await new Promise<void>((r) => gates.set(spec.id, r));
    };
    const five = (n: number): LabRunSpec => ({
      ...spec(n),
      objective: { ...LAB_DEFAULT_OBJECTIVE, period: '5m' },
    });
    answer = { host: true, runs: [spec(60), five(61), spec(62)], cancelled: [], openings: [] };
    const runs = new LabRuns(store.sql, client, cloud, executor, { slots: 3 });
    expect(await runs.pass()).toMatchObject({ received: 3, started: ids(60) });
    expect(runs.runningIds).toEqual([ids(60)]);
    await vi.waitFor(() => expect(gates.size).toBe(1));
    gates.get(ids(60))?.();
    await vi.waitFor(() => expect(runs.runningIds).toEqual([ids(61)]));
    await vi.waitFor(() => expect(gates.size).toBe(2));
    answer = { host: true, runs: [], cancelled: [], openings: [] };
    expect(await runs.pass()).toMatchObject({ started: null });
    gates.get(ids(61))?.();
    await vi.waitFor(() => expect(runs.runningIds).toEqual([ids(62)]));
    await vi.waitFor(() => expect(gates.size).toBe(3));
    gates.get(ids(62))?.();
    await runs.settle();
    expect(began).toEqual([ids(60), ids(61), ids(62)]);
  });

  it("waits while tonight's refresh rewrites its bars, and says it is busy on them (N951)", async () => {
    pushes.length = 0;
    for (const ddl of INTRADAY_REFRESH_SCHEMA) await store.sql.unsafe(ddl);
    await store.sql`insert into lab.intraday_refresh (period, owed, started_at, done_at)
      values ('1m', '{}'::jsonb, now(), now() - interval '1 day')`;
    let loaded: (() => void) | undefined;
    let release: (() => void) | undefined;
    const executor: LabRunExecutor = async (_spec, { report }) => {
      await new Promise<void>((r) => (loaded = r));
      await report.stage('screening');
      await new Promise<void>((r) => (release = r));
    };
    const one: LabRunSpec = { ...spec(70), objective: { ...LAB_DEFAULT_OBJECTIVE, period: '1m' } };
    answer = { host: true, runs: [one], cancelled: [], openings: [] };
    const runs = new LabRuns(store.sql, client, cloud, executor);
    expect(await runs.pass()).toMatchObject({ received: 1, started: null });
    expect(pushes.at(-1)?.message).toMatch(
      /^Waiting: the 1-minute bars are being brought up to date/,
    );
    // A refresh of other bars holds nothing; one cut off long ago neither.
    expect(await intradayRefreshing(store.sql, '5m')).toBeNull();
    await store.sql`update lab.intraday_refresh set started_at = now() - interval '9 hours'`;
    expect(await intradayRefreshing(store.sql, '1m')).toBeNull();
    // Finished: it starts, and the refresh sees it busy on 1-minute bars only.
    await store.sql`update lab.intraday_refresh set started_at = now() - interval '1 hour', done_at = now()`;
    answer = { host: true, runs: [], cancelled: [], openings: [] };
    expect(await runs.pass()).toMatchObject({ started: ids(70) });
    expect([runs.busyOn('1m'), runs.busyOn('5m'), runs.busyOn('day')]).toEqual([
      true,
      false,
      false,
    ]);
    // Once it has loaded its data it reads no more: the refresh goes ahead beside it (N949).
    await vi.waitFor(() => expect(loaded).toBeDefined());
    loaded?.();
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(runs.busyOn('1m')).toBe(false);
    release?.();
    await runs.settle();
    expect(runs.busyOn('1m')).toBe(false);
  });

  it('keeps the stocks a refresh owes on a connection shared with drizzle (N952)', async () => {
    // beforeAll handed this connection to drizzle, as the companion does (features.ts).
    for (const ddl of INTRADAY_REFRESH_SCHEMA) await store.sql.unsafe(ddl);
    await saveOwed(
      store.sql,
      { period: '5m' },
      new Map([
        [ids(1), '2026-01-02'],
        [ids(2), null],
      ]),
    );
    const [row] = await store.sql<{ owed: Record<string, string | null>; kind: string }[]>`
      select owed, jsonb_typeof(owed) as kind from lab.intraday_refresh where period = '5m'`;
    expect(row?.kind).toBe('object');
    expect(row?.owed).toEqual({ [ids(1)]: '2026-01-02', [ids(2)]: null });
  });

  it('works out its slots from the computer, or takes the number set (N906)', () => {
    expect(labRunSlots(undefined, { cores: 18, memoryBytes: 64 * 1024 ** 3 })).toBe(4);
    expect(labRunSlots(undefined, { cores: 8, memoryBytes: 16 * 1024 ** 3 })).toBe(1);
    expect(labRunSlots(undefined, { cores: 2, memoryBytes: 8 * 1024 ** 3 })).toBe(1);
    expect(labRunSlots(6)).toBe(6);
    expect(labRunSlots(20)).toBe(8);
  });

  it('starts a run during an update, holds a lockbox, and waits only for a rebuild of the ranks (N949)', async () => {
    const A = ids(900);
    for (const ddl of LAB_SCHEMA) await store.sql.unsafe(ddl);
    await store.sql`insert into lab.bar_state (instrument_id, bar_size, status, features_stale)
      values (${A}, '1d', 'ok', true)`;
    await store.sql`insert into lab.feature (instrument_id, bar_size, version, day, v)
      values (${A}, '1d', ${LAB_LIBRARY_VERSION}, '2024-01-02', '{1}')`;
    pushes.length = 0;
    let runsOfWork = 0;
    let scored = 0;
    let changedUnderIt = true;
    const executor: LabRunExecutor = async () => {
      runsOfWork += 1;
      if (changedUnderIt) throw new LabRunWaits('Waiting: it changed.');
    };
    let t = Date.parse('2026-12-17T07:00:00Z');
    const runs = new LabRuns(store.sql, client, cloud, executor, {
      now: () => new Date((t += 1_000)),
      lockbox: async () => {
        scored += 1;
      },
    });
    const opening = {
      id: ids(901),
      runId: ids(3),
      runNo: 3,
      candidateKey: '0:le:0.2',
      atoms: [{ col: 0, column: 'rsi:2', side: 'le' as const, q: 0.2, level: 18.5 }],
      objective: { win: LAB_DEFAULT_OBJECTIVE.win, costs: { slippageBps: 5 } },
      lockbox: { from: '2024-01-02', to: '2024-03-28' },
    };
    // No ranks stored at all: the run waits, and says why once.
    answer = { host: true, runs: [spec(3)], cancelled: [], openings: [opening] };
    expect(await runs.pass()).toMatchObject({ received: 1, started: null, lockboxes: 0 });
    answer = { host: true, runs: [], cancelled: [], openings: [opening] };
    expect(await runs.pass()).toMatchObject({ started: null });
    expect(pushes.at(-1)?.message).toMatch(/^Waiting: every day's ranks/);
    expect([runsOfWork, scored]).toEqual([0, 0]);

    // Ranks stored, features still being worked out again: the run starts (the engine leaves out
    // what the update may change); the lockbox waits for a finished store.
    await store.sql`insert into lab.feature_rank (instrument_id, bar_size, version, day, v)
      values (${A}, '1d', ${LAB_LIBRARY_VERSION}, '2024-01-02', '{1}')`;
    await store.sql`insert into lab.rank_state (bar_size, version, members)
      values ('1d', ${LAB_LIBRARY_VERSION}, ${await rankMembers(store.sql)})`;
    expect(await runs.pass()).toMatchObject({ started: ids(3), lockboxes: 0 });
    await runs.settle();
    expect(scored).toBe(0);
    // The engine found the ranks gone as it read: back to waiting.
    expect(pushes.at(-1)).toMatchObject({ status: 'running', message: 'Waiting: it changed.' });

    // A change of members ranks every day again: the run waits.
    await store.sql`update lab.rank_state set members = 'other'`;
    answer = { host: true, runs: [], cancelled: [], openings: [] };
    expect(await runs.pass()).toMatchObject({ started: null });
    expect(pushes.at(-1)?.message).toMatch(/^Waiting: every day's ranks/);

    // Finished: the run goes through, and the lockbox is scored.
    await store.sql`update lab.rank_state set members = ${await rankMembers(store.sql)}`;
    await store.sql`update lab.bar_state set features_stale = false`;
    changedUnderIt = false;
    answer = { host: true, runs: [], cancelled: [], openings: [opening] };
    expect(await runs.pass()).toMatchObject({ started: ids(3) });
    await runs.settle();
    expect(runsOfWork).toBe(2);
    const [row] = await store.sql<
      { status: string }[]
    >`select status from lab.run where id = ${ids(3)}`;
    expect(row?.status).toBe('done');
    answer = { host: true, runs: [], cancelled: [], openings: [opening] };
    expect(await runs.pass()).toMatchObject({ lockboxes: 1 });
  });
});
