import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LAB_DEFAULT_OBJECTIVE,
  LabLockboxResultPush,
  LabRunResultPush,
  type LabLockboxTask,
  type LabRunSpec,
} from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CompanionClient } from '../src/api';
import { localDatabase } from '../src/features';
import { LAB_SCHEMA } from '../src/lab';
import { labEngine, labLockbox } from '../src/lab-engine';
import { LAB_WAIT_EXIT, LabRunWaits } from '../src/lab-ready';
import { LAB_RUN_SCHEMA } from '../src/lab-runs';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * The engine as the host runs it (N746–N748), with the Python step stood in:
 * labels first, the engine's stages and progress reported as it prints them,
 * its result pushed once and checked against the result schema, and a failed
 * engine reported with its own last words.
 */

const isRoot = process.getuid?.() === 0;
const port = await freePort();
const RUN = '00000000-0000-4000-8000-000000000101';
const A = '00000000-0000-4000-8000-00000000000a';

const spec: LabRunSpec = {
  id: RUN,
  runNo: 1,
  objective: { ...LAB_DEFAULT_OBJECTIVE, searchFrom: '2024-01-02', searchTo: '2024-03-28' },
  lockbox: { from: '2025-01-02', to: '2026-12-16', committedAt: '2026-12-17T05:00:00.000Z' },
  seed: 7,
  trialCap: 1_000,
  maxConditions: 3,
  requestedAt: '2026-12-17T05:00:00.000Z',
};

const result = {
  runId: RUN,
  engine: 'lab-engine 1',
  seed: 7,
  fingerprint: 'f00d',
  seconds: { load: 1, total: 2 },
  folds: [],
  trials: { total: 10, search: 5, control: 5, effective: 5, effectiveRatio: 1, perFold: 5 },
  features: [],
  screens: [],
  candidates: [],
  control: { candidates: 0, p95: 0, best: 0 },
  method: { days: 0, mean: 0, t: 0, controlT: 0 },
  dataset: { rows: 10, days: 5, features: 4, unpricedByYear: {} },
};

let dir: string;
let store: LocalStore;
const pushes: { kind: string; key: string; payload: unknown }[] = [];
const client = {
  push: async (kind: string, key: string, payload: unknown) => {
    pushes.push({ kind, key, payload });
    return { pushId: '00000000-0000-4000-8000-000000000999', duplicate: false };
  },
} as unknown as CompanionClient;

function reporter() {
  const seen: string[] = [];
  return {
    seen,
    report: {
      signal: new AbortController().signal,
      stage: async (s: string) => void seen.push(s),
      progress: async (done: number, total: number) => void seen.push(`${done}/${total}`),
    },
  };
}

describe.skipIf(isRoot)('the discovery engine on the host (N747)', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-labengine-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
    localDatabase(store.sql);
    for (const ddl of [...LAB_SCHEMA, ...LAB_RUN_SCHEMA]) await store.sql.unsafe(ddl);
    let p = 100;
    for (
      let d = new Date('2024-01-02T00:00:00Z');
      d <= new Date('2024-03-28T00:00:00Z');
      d.setUTCDate(d.getUTCDate() + 1)
    ) {
      if (d.getUTCDay() % 6 === 0) continue;
      p *= d.getUTCDate() % 3 === 0 ? 1.02 : 0.99;
      await store.sql`insert into lab.bar (instrument_id, bar_size, day, open, high, low, close, volume)
        values (${A}, '1d', ${d.toISOString().slice(0, 10)}, ${p}, ${p}, ${p}, ${p}, 1000)`;
    }
  });

  afterAll(async () => {
    await store?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('labels, reports the engine stages, and pushes its result once', async () => {
    const calls: string[][] = [];
    const engine = labEngine({
      client,
      storeUrl: store.url,
      python: async () => 'python3',
      now: () => new Date('2026-12-17T06:00:00.000Z'),
      runner: async (args, o) => {
        calls.push(args);
        for (const line of [
          '{"stage": "preparing", "done": 0, "total": 1}',
          '{"stage": "screening", "done": 0, "total": 10}',
          '{"stage": "searching", "done": 250, "total": 10}',
          'a warning on stderr',
          '{"stage": "control", "done": 5, "total": 10}',
          '{"stage": "validating", "done": 10, "total": 10}',
        ])
          o.log(line);
        await writeFile(args[3]!, JSON.stringify(result));
        return { code: 0, tail: [] };
      },
    });
    const { seen, report } = reporter();
    await engine(spec, { sql: store.sql, report });
    expect(calls[0]?.slice(0, 2)).toEqual(['--run-id', RUN]);
    expect(seen[0]).toBe('labelling');
    expect(seen.filter((s) => !s.includes('/'))).toEqual([
      'labelling',
      'preparing',
      'screening',
      'searching',
      'control',
      'validating',
    ]);
    const sent = pushes.filter((p) => p.kind === 'lab_run_result');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.key).toBe(`lab_run_result:${RUN}`);
    expect(LabRunResultPush.parse(sent[0]?.payload).madeAt).toBe('2026-12-17T06:00:00.000Z');
  });

  it('repeats a finished run on its own labels, and never makes them again (N807)', async () => {
    const id = '00000000-0000-4000-8000-000000000102';
    const benchmark: LabRunSpec = { ...spec, id, runNo: 2, benchmarkOf: { id: RUN, runNo: 1 } };
    let started = 0;
    const engine = labEngine({
      client,
      storeUrl: store.url,
      python: async () => 'python3',
      runner: async (args) => {
        started += 1;
        await writeFile(args[3]!, JSON.stringify({ ...result, runId: id }));
        return { code: 0, tail: [] };
      },
    });
    // The repeated run has to be on this computer, with its labels.
    await expect(engine(benchmark, { sql: store.sql, report: reporter().report })).rejects.toThrow(
      /does not hold run 1/,
    );
    expect(started).toBe(0);

    await store.sql`insert into lab.run (id, run_no, spec, status)
      values (${RUN}, 1, ${JSON.stringify(spec)}::text::jsonb, 'done')`;
    // A price re-adjusted since would give another label: the saved one stays.
    await store.sql`update lab.label set ret = 0.123456 where run_id = ${RUN}`;
    await engine(benchmark, { sql: store.sql, report: reporter().report });
    expect(started).toBe(1);
    const kept = await store.sql<{ run_id: string; ret: number }[]>`
      select distinct run_id, ret from lab.label`;
    expect([...kept]).toEqual([{ run_id: RUN, ret: 0.123456 }]);
    expect(pushes.at(-1)?.key).toBe(`lab_run_result:${id}`);
  });

  it('reports a failed engine with its own last words', async () => {
    const engine = labEngine({
      client,
      storeUrl: store.url,
      python: async () => 'python3',
      runner: async () => ({ code: 1, tail: ['Traceback ...', 'MemoryError: out of memory'] }),
    });
    await expect(engine(spec, { sql: store.sql, report: reporter().report })).rejects.toThrow(
      /exit 1\): Traceback \.\.\. MemoryError: out of memory/,
    );
  });

  it('waits, and answers no lockbox opening, when the store is unfinished as the engine reads it (N842)', async () => {
    const before = pushes.length;
    const options = {
      client,
      storeUrl: store.url,
      python: async () => 'python3',
      runner: async () => ({ code: LAB_WAIT_EXIT, tail: ["Every day's ranks are ..."] }),
    };
    const task: LabLockboxTask = {
      id: '00000000-0000-4000-8000-000000000202',
      runId: RUN,
      runNo: 1,
      candidateKey: '0:le:0.2',
      atoms: [{ col: 0, column: 'rsi:2', side: 'le', q: 0.2, level: 18.5 }],
      objective: { win: LAB_DEFAULT_OBJECTIVE.win, costs: { slippageBps: 5 } },
      lockbox: { from: '2024-01-02', to: '2024-03-28' },
    };
    await store.sql`insert into lab.bar_state (instrument_id, bar_size, status, features_stale)
      values (${A}, '1d', 'ok', true)`;
    try {
      await expect(
        labEngine(options)(spec, { sql: store.sql, report: reporter().report }),
      ).rejects.toThrow(/^Waiting: the features of 1 stock are being worked out again/);
      await expect(labLockbox(options)(task, store.sql)).rejects.toBeInstanceOf(LabRunWaits);
      expect(pushes).toHaveLength(before);
    } finally {
      await store.sql`delete from lab.bar_state`;
    }
  });

  it('scores a frozen candidate on the lockbox, pushes the figures, and leaves no labels behind (N748)', async () => {
    const task: LabLockboxTask = {
      id: '00000000-0000-4000-8000-000000000201',
      runId: RUN,
      runNo: 1,
      candidateKey: '0:le:0.2',
      atoms: [{ col: 0, column: 'rsi:2', side: 'le', q: 0.2, level: 18.5 }],
      objective: { win: LAB_DEFAULT_OBJECTIVE.win, costs: { slippageBps: 5 } },
      lockbox: { from: '2024-01-02', to: '2024-03-28' },
    };
    let labelled = 0;
    const scorer = labLockbox({
      client,
      storeUrl: store.url,
      python: async () => 'python3',
      runner: async (args) => {
        const [row] = await store.sql<{ n: number }[]>`
          select count(*)::int as n from lab.label where run_id = ${args[1] ?? ''}`;
        labelled = row?.n ?? 0;
        expect(JSON.parse(args[5] ?? '{}')).toMatchObject({
          from: '2024-01-02',
          atoms: task.atoms,
        });
        await writeFile(
          args[3] ?? '',
          JSON.stringify({
            from: '2024-01-02',
            to: '2024-03-28',
            rows: 50,
            events: 9,
            days: 9,
            mean: 0.01,
            sharpe: 0.3,
            t: 0.9,
            hitRate: 0.6,
            years: [],
          }),
        );
        return { code: 0, tail: [] };
      },
    });
    await scorer(task, store.sql);
    expect(labelled).toBeGreaterThan(30);
    const sent = pushes.filter((p) => p.kind === 'lab_lockbox_result');
    expect(LabLockboxResultPush.parse(sent.at(-1)?.payload)).toMatchObject({
      result: { events: 9 },
      error: null,
    });
    const [left] = await store.sql<{ n: number }[]>`
      select count(*)::int as n from lab.label where run_id like 'lockbox:%'`;
    expect(left?.n).toBe(0);

    const failing = labLockbox({
      client,
      storeUrl: store.url,
      python: async () => 'python3',
      runner: async () => ({ code: 1, tail: ['ValueError: column rsi:2 is not in this library'] }),
    });
    await failing({ ...task, id: '00000000-0000-4000-8000-000000000202' }, store.sql);
    expect(LabLockboxResultPush.parse(pushes.at(-1)?.payload)).toMatchObject({
      result: null,
      error: expect.stringMatching(/not in this library/),
    });
  });
});
