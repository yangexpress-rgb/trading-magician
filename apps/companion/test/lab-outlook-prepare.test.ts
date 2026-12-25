import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDatabase } from '../src/features';
import { LAB_SCHEMA } from '../src/lab';
import { LAB_INDEX_SERIES } from '../src/lab-index';
import {
  outlookDryRun,
  outlookPrepare,
  preopenFilesMissing,
  type PrepareOptions,
} from '../src/lab-outlook';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * The order of a run's preparation (owner's review of PR 736): the VIX futures files come after
 * the pre-market read on the pre-open, and never on the outcome. Nothing is fetched for the
 * overnight number, nor for an evening snapshot (reading 64).
 */

const isRoot = process.getuid?.() === 0;
const port = await freePort();
const AAPL = '00000000-0000-4000-8000-0000000000b1';
let dir: string;
let store: LocalStore;
let calls: string[] = [];
let lines: string[] = [];
/** The members' 5-minute bars the app answers with. */
let barFeed: Record<string, string> = {};

const cloud = {
  ask: async <T>(_kind: 'lab_symbol_bars', request: unknown): Promise<T> => {
    const r = request as { from: string; to: string };
    calls.push(`bars ${r.from}-${r.to}`);
    return { bars: barFeed } as T;
  },
};
const fetchText = async (url: string) => {
  calls.push(url.includes('/VX/') ? 'vx' : 'index file');
  throw new Error('offline in this test');
};

describe.skipIf(isRoot)('a run’s preparation on the host (reading 52)', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-prepare-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
    localDatabase(store.sql);
    for (const ddl of LAB_SCHEMA) await store.sql.unsafe(ddl);
    await store.sql`
      insert into companion.membership_period (group_id, symbol, instrument_id, from_date, to_date)
      values ('sp500', 'AAPL', ${AAPL}, '2000-01-03', null)`;
  }, 120_000);
  afterAll(async () => {
    await store?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const prepare = (options: PrepareOptions = {}) =>
    outlookPrepare(store.sql, cloud, (l) => lines.push(l), undefined, fetchText, options);
  const kinds = (list: string[]) => [...new Set(list)];

  it('reads the VIX futures after the pre-market bars on the pre-open', async () => {
    calls = [];
    // 2026-12-21 09:10 New York.
    await prepare()(
      'preopen',
      { day: '2026-12-21', prior: '2026-12-18' },
      new Date('2026-12-21T14:10:00Z'),
    );
    expect(kinds(calls)).toEqual(['index file', 'bars 04:00-09:35', 'vx']);
  });

  it('reads on the pre-open only the index files still missing (reading 64)', async () => {
    const all = LAB_INDEX_SERIES.map((s) => s.series);
    const spreads = ['baa10y', 't10y2y'];
    // Everything the run reads is held from the publishers, but the VIX only as a quote.
    for (const series of all)
      await store.sql`
        insert into lab.index_series (series, day, value, first_value, source)
        values (${series}, ${spreads.includes(series) ? '2026-12-17' : '2026-12-18'}, 1, 1,
                ${series === 'vix' ? 'quote' : 'cboe'})`;
    const session = { day: '2026-12-21', prior: '2026-12-18' };
    expect(await preopenFilesMissing(store.sql, session)).toEqual(['vix']);
    calls = [];
    await prepare()('preopen', session, new Date('2026-12-21T14:10:00Z'));
    expect(calls.filter((c) => c === 'index file')).toHaveLength(1);
    await store.sql`update lab.index_series set source = 'cboe' where series = 'vix'`;
    calls = [];
    await prepare()('preopen', session, new Date('2026-12-21T14:10:00Z'));
    expect(kinds(calls)).toEqual(['bars 04:00-09:35', 'vx']);
    // The outcome run reads them all, held or not.
    calls = [];
    await prepare()('outcome', session, new Date('2026-12-21T21:31:00Z'));
    expect(calls.filter((c) => c === 'index file')).toHaveLength(all.length);
    await store.sql`delete from lab.index_series`;
  });

  it('a late pre-open run reads the pre-market to 09:05, the same as one on time (reading 63)', async () => {
    const bar = (time: string, price: number) => ({
      t: `2026-12-21T${time}:00Z`,
      o: price,
      h: price,
      l: price,
      c: price,
      v: 100,
      vw: price,
    });
    // 09:00, then 09:05 and 09:10 New York: only the first is finished by 09:05.
    barFeed = {
      AAPL: JSON.stringify([bar('14:00', 251), bar('14:05', 260), bar('14:10', 270)]),
    };
    const stored = async (ranAt: string) => {
      await prepare()(
        'preopen',
        { day: '2026-12-21', prior: '2026-12-18' },
        new Date(`2026-12-21T${ranAt}Z`),
      );
      const [row] = await store.sql`
        select pre_bars, pre_last, pre_volume from lab.premarket
         where day = '2026-12-21' and symbol = 'AAPL'`;
      return { ...row };
    };
    lines = [];
    const onTime = await stored('14:10:00');
    expect(onTime).toMatchObject({ pre_bars: 1, pre_last: 251 });
    expect(await stored('14:22:00')).toEqual(onTime);
    expect(await stored('14:29:30')).toEqual(onTime);
    expect(lines.filter((l) => l.includes('members traded before 09:05'))).toHaveLength(3);
    barFeed = {};
  });

  it('fetches nothing for the overnight number or for an evening snapshot', async () => {
    calls = [];
    for (const kind of ['preclose', 'close'] as const)
      await prepare()(
        kind,
        { day: '2026-12-21', prior: '2026-12-18' },
        new Date('2026-12-19T02:30:00Z'),
      );
    expect(calls).toEqual([]);
  });

  it('never reads the VIX futures on the outcome run', async () => {
    calls = [];
    await prepare()(
      'outcome',
      { day: '2026-12-18', prior: '2026-12-17' },
      new Date('2026-12-18T22:00:00Z'),
    );
    expect(calls).not.toContain('vx');
    expect(calls).toContain('bars 04:00-09:35');
  });

  it('a dry run times each step and says when it would have frozen', async () => {
    const session = { day: '2026-12-21', prior: '2026-12-18' };
    let stageArgs: unknown;
    const preopen = await outlookDryRun(
      {
        prepare: (options) => prepare(options),
        stage: async (_stage, a) => {
          stageArgs = a;
          return { ready: false, reason: 'test' };
        },
      },
      'preopen',
      session,
    );
    expect(stageArgs).toEqual({ ...session, snapshot: 'preopen' });
    expect(preopen.steps.map((s) => s.what)).toEqual([
      'reading the index files',
      "reading 2026-12-21's pre-market bars",
      'reading the VIX futures settlements',
    ]);
    expect(preopen.steps.every((s) => s.seconds >= 0)).toBe(true);
    const took = preopen.prepareSeconds + preopen.stageSeconds;
    expect(Date.parse(preopen.wouldFreezeAt) - Date.parse(preopen.dueAt)).toBeCloseTo(
      took * 1000,
      -1,
    );
    expect(preopen.wouldFreezeAtNewYork.startsWith('09:10')).toBe(true);
    // Due 09:10, the pre-market read to 09:05.
    expect(preopen.dueAt).toBe('2026-12-21T14:10:00.000Z');
    expect(preopen.premarketCutoff).toBe('09:05');
    expect(preopen).toMatchObject({ ready: false, reason: 'test' });
  });
});
