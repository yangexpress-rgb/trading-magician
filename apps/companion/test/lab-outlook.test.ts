import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  freezeSnapshot,
  outlookEnv,
  outcomeLate,
  outcomeSession,
  outlookPrepare,
  outlookStatus,
  reconcileMonth,
  recordOutcome,
  runTiming,
  snapshotDeadline,
  snapshotDueAt,
  snapshotSession,
  syncOutlookServer,
  type OutlookDeps,
  type StageResult,
} from '../src/lab-outlook';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * The index outlook's live run on the ML host (spec §4, §9, §10b; readings
 * 11, 12, 24, 26, 28): which session a run is for, what a late run does, and
 * the append-only daily record.
 */

// Friday 2026-12-18 and Monday 2026-12-21, New York on winter time (UTC-5).
const at = (iso: string) => new Date(iso);

describe('which session a run is for', () => {
  it('the close snapshot is for the session after the last finished one', () => {
    expect(snapshotSession('close', at('2026-12-18T21:31:00Z'))).toEqual({
      day: '2026-12-21',
      prior: '2026-12-18',
    });
    // Over the weekend and on Monday before the open it is still Monday's.
    expect(snapshotSession('close', at('2026-12-20T15:00:00Z'))?.day).toBe('2026-12-21');
    expect(snapshotSession('close', at('2026-12-21T13:00:00Z'))?.day).toBe('2026-12-21');
    // Before Friday's close the last finished session is Thursday.
    expect(snapshotSession('close', at('2026-12-18T20:59:00Z'))).toEqual({
      day: '2026-12-18',
      prior: '2026-12-17',
    });
  });

  it('the pre-open snapshot is for today, on trading days only', () => {
    expect(snapshotSession('preopen', at('2026-12-21T14:10:00Z'))).toEqual({
      day: '2026-12-21',
      prior: '2026-12-18',
    });
    expect(snapshotSession('preopen', at('2026-12-19T14:10:00Z'))).toBeUndefined();
    expect(snapshotSession('preopen', at('2026-12-25T14:10:00Z'))).toBeUndefined();
  });

  it('the pre-close snapshot is made in a session for the next one, due ten minutes before the close', () => {
    const friday = { day: '2026-12-21', prior: '2026-12-18' };
    expect(snapshotSession('preclose', at('2026-12-18T20:50:00Z'))).toEqual(friday);
    expect(snapshotSession('preclose', at('2026-12-19T20:50:00Z'))).toBeUndefined();
    expect(snapshotDueAt('preclose', friday)).toEqual(at('2026-12-18T20:50:00Z'));
    expect(snapshotDeadline('preclose', friday)).toBe(Date.parse('2026-12-18T21:00:00Z'));
    expect(snapshotDeadline('close', friday)).toBe(Date.parse('2026-12-21T14:30:00Z'));
    expect(runTiming('preclose', friday, at('2026-12-18T20:53:00Z'))).toEqual({
      ranAt: '2026-12-18T20:53:00.000Z',
      ranAtNewYork: '15:53',
      due: '15:50',
      lateMinutes: 3,
      afterOpen: false,
    });
    // Christmas Eve closes at 13:00; the next session is Monday the 28th.
    const eve = snapshotSession('preclose', at('2026-12-24T17:50:00Z'));
    expect(eve).toEqual({ day: '2026-12-28', prior: '2026-12-24' });
    expect(runTiming('preclose', eve!, at('2026-12-24T17:50:20Z'))).toMatchObject({
      due: '12:50',
      lateMinutes: 0,
    });
  });

  it('the pre-close run fetches nothing', async () => {
    const refuse = () => {
      throw new Error('nothing may be read');
    };
    const steps: string[] = [];
    const prepare = outlookPrepare(
      refuse as never,
      { ask: refuse },
      refuse,
      refuse as never,
      refuse,
      { step: (what) => steps.push(what) },
    );
    await prepare(
      'preclose',
      { day: '2026-12-21', prior: '2026-12-18' },
      at('2026-12-18T20:50:00Z'),
    );
    expect(steps).toEqual([]);
  });

  it('the outcome is for the last finished session', () => {
    expect(outcomeSession(at('2026-12-21T21:30:00Z'))).toEqual({
      day: '2026-12-21',
      prior: '2026-12-18',
    });
    expect(outcomeSession(at('2026-12-21T15:00:00Z')).day).toBe('2026-12-18');
  });
});

describe('when an outcome may leave light members out (owner, 2026-12-21)', () => {
  it('from 90 minutes after the close: 17:30 New York, 14:30 on a half day', () => {
    expect(outcomeLate('2026-12-21', at('2026-12-21T21:31:00Z'))).toBe(false);
    expect(outcomeLate('2026-12-21', at('2026-12-21T22:29:59Z'))).toBe(false);
    expect(outcomeLate('2026-12-21', at('2026-12-21T22:30:00Z'))).toBe(true);
    // Christmas Eve closes at 13:00.
    expect(outcomeLate('2026-12-24', at('2026-12-24T19:29:00Z'))).toBe(false);
    expect(outcomeLate('2026-12-24', at('2026-12-24T19:30:00Z'))).toBe(true);
    // The next morning's official pass is past it.
    expect(outcomeLate('2026-12-21', at('2026-12-22T14:00:00Z'))).toBe(true);
  });
});

describe('what the outlook’s Python is started with (N894)', () => {
  it('reads the bar settings of its own home, and a copy of the market store when one is named', () => {
    const before = process.env.TM_MARKET_STORE_DSN;
    try {
      delete process.env.TM_MARKET_STORE_DSN;
      expect(outlookEnv('/copy', 'postgres://x')).toMatchObject({
        TM_COMPANION_HOME: '/copy',
        DATABASE_URL: 'postgres://x',
      });
      expect(outlookEnv('/copy', 'postgres://x')).not.toHaveProperty('TM_MARKET_STORE_DSN');
      process.env.TM_MARKET_STORE_DSN = 'postgres://clone';
      expect(outlookEnv('/copy', 'postgres://x').TM_MARKET_STORE_DSN).toBe('postgres://clone');
    } finally {
      if (before === undefined) delete process.env.TM_MARKET_STORE_DSN;
      else process.env.TM_MARKET_STORE_DSN = before;
    }
  });
});

describe('a late run', () => {
  it('records how late it ran and whether the open had passed', () => {
    const monday = { day: '2026-12-21', prior: '2026-12-18' };
    expect(runTiming('close', monday, at('2026-12-19T02:31:00Z'))).toMatchObject({
      due: '21:30',
      ranAtNewYork: '21:31',
      lateMinutes: 1,
      afterOpen: false,
    });
    expect(runTiming('preopen', monday, at('2026-12-21T14:20:00Z'))).toMatchObject({
      due: '09:10',
      ranAtNewYork: '09:20',
      lateMinutes: 10,
      afterOpen: false,
      // The cut of every day of the history, however late the run (reading 63).
      premarketCutoff: '09:05',
    });
    expect(runTiming('preopen', monday, at('2026-12-21T14:30:00Z')).afterOpen).toBe(true);
    expect(runTiming('preopen', monday, at('2026-12-21T14:05:00Z')).lateMinutes).toBe(0);
  });
});

const index = (name: 'spx' | 'ndx', pUp: number, preopen = false) => ({
  index: name,
  predictions: [
    { label: 'cc', source: 'base', pUp },
    { label: 'oc', source: 'base', pUp: 0.52 },
    ...(preopen ? [] : [{ label: 'co', source: 'base', pUp: 0.57 }]),
  ],
  setups: [{ key: 'washout', name: 'Washout' }],
  vix: 20.38,
  impliedMove: preopen ? 0.004 : null,
  coverage: preopen ? 0.93 : null,
  rebuiltClose: false,
});

const snapshotResult = (day: string, snapshot: 'close' | 'preopen', pUp = 0.54): StageResult => ({
  ready: true,
  push: {
    day,
    snapshot,
    frozenAt: '2026-12-18T21:31:02.123Z',
    version: 'baselines-2026-12-c3',
    codeVersion: 'index-outlook 3',
    indexes: [
      index('spx', pUp, snapshot === 'preopen'),
      index('ndx', 0.55, snapshot === 'preopen'),
    ],
  },
  version: {
    version: 'baselines-2026-12-c3',
    code_version: 'index-outlook 3',
    fit_through: '2026-11-30',
    indexes: { spx: { base: { cc: 0.54 } } },
  },
  features: { spx: { prior_close: { vix: 20.38 } }, ndx: {} },
  context: { prior: '2026-12-18', event_day: false },
});

const isRoot = process.getuid?.() === 0;
const port = await freePort();
let dir: string;
let store: LocalStore;

describe.skipIf(isRoot)('the daily record on the host', () => {
  const pushes: { kind: string; key: string; payload: unknown }[] = [];
  let pushFails = false;
  let stageCalls = 0;
  let stage: (
    stage: string,
    args: { day: string; snapshot?: string; late?: boolean },
  ) => StageResult;
  let now = at('2026-12-19T02:31:00Z');
  let server: unknown = { entries: [], snapshots: [] };
  const deps = (): OutlookDeps => ({
    sql: store.sql,
    client: {
      push: async (kind, key, payload) => {
        if (pushFails) throw new Error('the server could not be reached');
        pushes.push({ kind, key, payload });
        return {
          pushId: `00000000-0000-4000-8000-${String(pushes.length).padStart(12, '0')}`,
          duplicate: false,
        };
      },
    },
    ask: async <T>() => server as T,
    stage: async (name, args) => {
      stageCalls += 1;
      return stage(name, args);
    },
    now: () => now,
  });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-outlook-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
  }, 120_000);
  afterAll(async () => {
    await store?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('waits without a record while something has not arrived', async () => {
    stage = () => ({ ready: false, reason: 'The VIX close for 2026-12-18 has not arrived' });
    expect(await freezeSnapshot(deps(), 'close')).toEqual({
      status: 'not_ready',
      day: '2026-12-21',
      reason: 'The VIX close for 2026-12-18 has not arrived',
    });
    expect(await store.sql`select 1 from lab.outlook_snapshot`).toHaveLength(0);
    expect(pushes).toHaveLength(0);
  });

  it('freezes a snapshot once: record first, then sent; a second run changes nothing', async () => {
    stage = (_, a) => snapshotResult(a.day, 'close');
    expect(await freezeSnapshot(deps(), 'close')).toEqual({
      status: 'frozen',
      day: '2026-12-21',
      pushed: true,
      note: '1 min after 21:30, with the data held then',
    });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({
      kind: 'index_outlook_snapshot',
      key: 'outlook:2026-12-21:close',
      payload: { day: '2026-12-21', snapshot: 'close', version: 'baselines-2026-12-c3' },
    });
    const [row] = await store.sql`
      select version, push, features, context, run from lab.outlook_snapshot
       where day = '2026-12-21' and snapshot = 'close'`;
    expect(row).toMatchObject({
      version: 'baselines-2026-12-c3',
      features: { spx: { prior_close: { vix: 20.38 } } },
      context: { prior: '2026-12-18' },
      run: { due: '21:30', ranAtNewYork: '21:31', lateMinutes: 1 },
    });
    const [version] = await store.sql`select fit_through::text, params from lab.outlook_version`;
    expect(version).toMatchObject({ fit_through: '2026-11-30', params: { indexes: {} } });

    // A later run would compute other numbers: it is not asked, and the stored ones go out again.
    const before = stageCalls;
    stage = (_, a) => snapshotResult(a.day, 'close', 0.9);
    expect(await freezeSnapshot(deps(), 'close')).toEqual({
      status: 'already',
      day: '2026-12-21',
      pushed: true,
    });
    expect(stageCalls).toBe(before);
    expect(pushes[1]).toEqual(pushes[0]);
  });

  it('refuses any change to the record', async () => {
    await expect(store.sql`update lab.outlook_snapshot set version = 'other'`).rejects.toThrow(
      /append-only/,
    );
    await expect(store.sql`delete from lab.outlook_version`).rejects.toThrow(/append-only/);
  });

  it('keeps and sends which daily bars a run read, and why not the market store’s (N894)', async () => {
    now = at('2026-12-11T14:10:00Z');
    const reason = 'The market store’s night update for 2026-12-10 is not finished';
    const bars = { wanted: 'market_store', source: 'lab', reason };
    stage = (_, a) => ({ ...snapshotResult(a.day, 'preopen'), bars });
    const lines: string[] = [];
    await freezeSnapshot({ ...deps(), log: (l) => lines.push(l) }, 'preopen');
    expect(pushes.at(-1)?.payload).toMatchObject({ bars: { source: 'lab', reason } });
    expect(lines.join('\n')).toContain(`own bars: ${reason}`);
    const [row] = await store.sql`
      select context, push from lab.outlook_snapshot where day = '2026-12-11'`;
    expect(row?.context).toEqual({ prior: '2026-12-18', event_day: false, bars });
    const [shown] = await outlookStatus(store.sql, 1);
    expect(shown).toMatchObject({ day: '2026-12-21' });
    const held = (await outlookStatus(store.sql)).find((s) => s.day === '2026-12-11');
    expect(held).toMatchObject({ barSource: 'lab', barReason: reason });
    // A run set to the companion's own bars says nothing: its message is as it always was.
    const plain = pushes.find((p) => p.key === 'outlook:2026-12-21:close');
    expect(plain?.payload).not.toHaveProperty('bars');
  });

  it('keeps a snapshot it could not send and sends it on the next run', async () => {
    now = at('2026-12-21T14:20:00Z');
    stage = (_, a) => snapshotResult(a.day, 'preopen');
    pushFails = true;
    const lines: string[] = [];
    const first = await freezeSnapshot({ ...deps(), log: (l) => lines.push(l) }, 'preopen');
    expect(first).toMatchObject({ status: 'frozen', day: '2026-12-21', pushed: false });
    expect(first).toMatchObject({ note: '10 min after 09:10, with the data held then' });
    expect(lines.join('\n')).toMatch(/frozen here but could not be sent/);
    pushFails = false;
    expect(await freezeSnapshot(deps(), 'preopen')).toMatchObject({
      status: 'already',
      pushed: true,
    });
    expect(pushes.at(-1)).toMatchObject({ key: 'outlook:2026-12-21:preopen' });
    const [row] = await store.sql`
      select run from lab.outlook_snapshot where day = '2026-12-21' and snapshot = 'preopen'`;
    expect(row?.run).toMatchObject({ lateMinutes: 10, premarketCutoff: '09:05' });
  });

  it('notes a run at or after the open as missed, with the reason', async () => {
    now = at('2026-12-22T14:30:00Z');
    const before = stageCalls;
    const result = await freezeSnapshot(deps(), 'preopen');
    expect(result).toMatchObject({ status: 'late', day: '2026-12-22' });
    expect(stageCalls).toBe(before);
    const missed = await store.sql`select day::text, snapshot, reason from lab.outlook_missed`;
    expect(missed).toHaveLength(1);
    expect(missed[0]).toMatchObject({ day: '2026-12-22', snapshot: 'preopen' });
    expect(missed[0]?.reason).toMatch(/09:30 New York time, at or after the session's open/);
    // A day given by hand is held to the same rule; a day without a session has no snapshot.
    expect(await freezeSnapshot(deps(), 'preopen', { day: '2026-12-17' })).toMatchObject({
      status: 'late',
    });
    expect(await freezeSnapshot(deps(), 'preopen', { day: '2026-12-26' })).toMatchObject({
      status: 'no_session',
    });
  });

  it('a pre-open run that is only done after the open is missed, not recorded (reading 63)', async () => {
    const run = async (doneAt: string) => {
      now = at('2026-12-28T14:29:00Z');
      stage = (_, a) => {
        now = at(doneAt);
        return snapshotResult(a.day, 'preopen');
      };
      return freezeSnapshot(deps(), 'preopen');
    };
    const sent = pushes.length;
    expect(await run('2026-12-28T14:30:00Z')).toEqual({
      status: 'late',
      day: '2026-12-28',
      reason: "The run finished at 09:30 New York time, at or after the session's open",
    });
    expect(pushes).toHaveLength(sent);
    expect(
      await store.sql`select 1 from lab.outlook_snapshot where day = '2026-12-28'`,
    ).toHaveLength(0);
    const [miss] = await store.sql`
      select reason from lab.outlook_missed where day = '2026-12-28' and snapshot = 'preopen'`;
    expect(miss?.reason).toMatch(/finished at 09:30/);
  });

  it('the overnight number must be done before the prior close; a store made before it takes the new kind', async () => {
    // As a store made before reading 62 stands: two kinds allowed.
    await store.sql.unsafe(`alter table lab.outlook_snapshot
      drop constraint outlook_snapshot_snapshot_check,
      add constraint outlook_snapshot_snapshot_check check (snapshot in ('close', 'preopen'))`);
    const preclose = (day: string): StageResult => ({
      ready: true,
      push: {
        day,
        snapshot: 'preclose',
        frozenAt: '2026-12-22T20:50:06.000Z',
        version: 'preclose-1-0123456789ab',
        codeVersion: 'index-outlook-preclose 1',
        indexes: [
          {
            ...index('spx', 0.5),
            predictions: [{ label: 'co', source: 'base', pUp: 0.56 }],
            vix: null,
          },
        ],
      },
      version: {
        version: 'preclose-1-0123456789ab',
        code_version: 'index-outlook-preclose 1',
        fit_through: '2024-12-31',
      },
      features: {},
      context: {},
    });
    now = at('2026-12-22T20:50:00Z');
    stage = (_, a) => preclose(a.day);
    expect(await freezeSnapshot(deps(), 'preclose')).toMatchObject({
      status: 'frozen',
      day: '2026-12-23',
      pushed: true,
    });
    expect(pushes.at(-1)).toMatchObject({ key: 'outlook:2026-12-23:preclose' });
    // Computed, but the close passed meanwhile: not recorded, noted as missed.
    now = at('2026-12-23T20:59:50Z');
    stage = (_, a) => {
      now = at('2026-12-23T21:00:02Z');
      return preclose(a.day);
    };
    const sent = pushes.length;
    expect(await freezeSnapshot(deps(), 'preclose')).toEqual({
      status: 'late',
      day: '2026-12-24',
      reason: 'The run finished at 16:00 New York time, at or after the close of 2026-12-23',
    });
    // Started at the close or later: the stage is not run.
    const before = stageCalls;
    expect(await freezeSnapshot(deps(), 'preclose', { day: '2026-12-24' })).toMatchObject({
      status: 'late',
      reason: 'The run started at 16:00 New York time, at or after the close of 2026-12-23',
    });
    expect(stageCalls).toBe(before);
    expect(pushes).toHaveLength(sent);
    expect(
      await store.sql`select 1 from lab.outlook_snapshot where day = '2026-12-24'`,
    ).toHaveLength(0);
  });

  it("copies the owner's entries and the server's arrival times", async () => {
    server = {
      entries: [
        {
          day: '2026-12-21',
          index: 'spx',
          direction: 'up',
          confidence: 70,
          reason: 'dip',
          enteredAt: '2026-12-21T13:40:00.000Z',
        },
        {
          day: '2026-12-21',
          index: 'spx',
          direction: 'down',
          confidence: 60,
          reason: null,
          enteredAt: '2026-12-21T14:05:00.000Z',
        },
      ],
      snapshots: [
        { day: '2026-12-21', snapshot: 'close', receivedAt: '2026-12-18T21:31:05.000Z' },
        // After 09:30: in time for nothing.
        { day: '2026-12-21', snapshot: 'preopen', receivedAt: '2026-12-21T14:31:00.000Z' },
      ],
    };
    expect(await syncOutlookServer(deps(), '2026-12-18')).toEqual({ calls: 2, arrivals: 2 });
    expect(await syncOutlookServer(deps(), '2026-12-18')).toEqual({ calls: 0, arrivals: 0 });
    const arrivals =
      await store.sql`select snapshot, counts from lab.outlook_arrival order by snapshot`;
    expect(arrivals.map((a) => [a.snapshot, a.counts])).toEqual([
      ['close', { cc: true, oc: true, co: true }],
      ['preopen', { cc: false, oc: false, co: false }],
    ]);
  });

  it('records what the session did and scores every frozen number and the last call', async () => {
    now = at('2026-12-21T21:31:00Z');
    const outcome = (rebuilt: boolean): StageResult => ({
      ready: true,
      push: {
        day: '2026-12-21',
        outcomes: [
          { index: 'spx', cc: 0.004, co: 0.001, oc: 0.003, rebuiltClose: rebuilt },
          { index: 'ndx', cc: -0.002, co: null, oc: null, rebuiltClose: true },
        ],
        codeVersion: 'index-outlook 3',
      },
      detail: { spx: { weight_0935: 0.99 }, ndx: { weight_0935: 0.9 } },
    });
    const late: (boolean | undefined)[] = [];
    stage = (_name, args) => {
      late.push(args.late);
      return outcome(true);
    };
    const first = await recordOutcome(deps());
    // At 16:31 New York the stage is told to wait for every member's bar.
    expect(late).toEqual([false]);
    // SPX: close 3 + pre-open 2 numbers + the call on two labels; NDX: close-to-close only, twice.
    expect(first).toEqual({ status: 'recorded', day: '2026-12-21', scores: 9, pushed: true });
    expect(pushes.at(-1)).toMatchObject({
      kind: 'index_outlook_outcome',
      key: 'outlook-outcome:2026-12-21:spx-rebuilt,ndx-rebuilt',
    });
    const call = await store.sql`
      select label, p_up, up, hit, brier from lab.outlook_score
       where snapshot = 'call' order by label`;
    // The last entry stands: 60% down is 0.40 up, and the day closed up.
    expect(call.map((c) => [c.label, c.p_up, c.up, c.hit])).toEqual([
      ['cc', 0.4, true, false],
      ['oc', 0.4, true, false],
    ]);
    expect(call[0]?.brier).toBeCloseTo(0.36, 10);
    expect(await recordOutcome(deps())).toMatchObject({ status: 'already', scores: 0 });

    // The official close arrives for SPX: a second outcome and its scores, beside the first.
    stage = () => outcome(false);
    expect(await recordOutcome(deps())).toMatchObject({ status: 'recorded', scores: 7 });
    expect(pushes.at(-1)).toMatchObject({
      key: 'outlook-outcome:2026-12-21:spx-official,ndx-rebuilt',
    });
    const rows = await store.sql`
      select index_id, rebuilt_close from lab.outlook_outcome order by index_id, rebuilt_close`;
    expect(rows.map((r) => [r.index_id, r.rebuilt_close])).toEqual([
      ['ndx', true],
      ['spx', false],
      ['spx', true],
    ]);
  });

  it('lists the last sessions: frozen, arrived, in time, missed', async () => {
    const status = await outlookStatus(store.sql);
    expect(
      status.map((s) => [s.day, s.snapshot, s.frozenAt !== null, s.counts?.cc ?? null]),
    ).toEqual([
      ['2026-12-28', 'preopen', false, null],
      ['2026-12-24', 'preclose', false, null],
      ['2026-12-23', 'preclose', true, null],
      ['2026-12-22', 'preopen', false, null],
      ['2026-12-21', 'close', true, true],
      ['2026-12-21', 'preopen', true, false],
      ['2026-12-17', 'preopen', false, null],
      ['2026-12-11', 'preopen', true, null],
    ]);
    expect(status[4]).toMatchObject({ frozenAt: '2026-12-18 16:31:02', lateMinutes: 1 });
    expect(status[0]?.missed).toMatch(/finished at 09:30 .* at or after the session's open/);
    expect(status[1]?.missed).toMatch(/at or after the close of 2026-12-23/);
    expect(status[3]?.missed).toMatch(/started at 09:30 .* at or after the session's open/);
  });
  it('reconciles a snapshot that carried model numbers once its data is complete, and only once', async () => {
    // The close snapshot for Tuesday 2026-12-22, frozen Monday evening with model numbers.
    now = at('2026-12-22T02:31:00Z');
    stage = (_, a) => {
      const r = snapshotResult(a.day, 'close') as { features: object } & StageResult;
      return {
        ...r,
        features: {
          ...r.features,
          model: { file: 'live-59d034e80658.json', sha256: 'abc', series: { 'spx-cc-close': {} } },
        },
      };
    };
    expect(await freezeSnapshot(deps(), 'close')).toMatchObject({
      status: 'frozen',
      day: '2026-12-22',
    });

    now = at('2026-12-22T21:31:00Z');
    const calls: string[] = [];
    let ready = false;
    const lines: string[] = [];
    stage = (name, a) => {
      calls.push(`${name}:${a.day}:${a.snapshot ?? ''}`);
      if (name === 'reconcile')
        return ready
          ? {
              ready: true,
              push: null,
              reason: null,
              result: {
                columns_differ: 2,
                champion_flags: 1,
                series: {
                  'spx-cc-close': {
                    columns: [
                      { column: 'vol_vix', reason: 'quote vs publisher' },
                      { column: 'own_ret_1', reason: 'quote vs publisher' },
                    ],
                    flagged: true,
                  },
                },
              },
            }
          : { ready: false, reason: "the publishers' NDX close for 2026-12-21 is not in yet" };
      return {
        ready: true,
        push: {
          day: '2026-12-22',
          outcomes: [{ index: 'spx', cc: 0.001, co: 0, oc: 0.001, rebuiltClose: true }],
          codeVersion: 'index-outlook 11',
        },
        detail: {},
      };
    };
    await recordOutcome({ ...deps(), log: (l) => lines.push(l) });
    // Only the snapshot with model numbers is reconciled; not ready leaves no row.
    expect(calls).toEqual(['outcome:2026-12-22:', 'reconcile:2026-12-22:close']);
    expect(lines.join('\n')).toMatch(/reconciliation waits: the publishers' NDX close/);
    expect(await store.sql`select 1 from lab.outlook_reconcile`).toHaveLength(0);

    // The next outcome run (the official close arrives) reconciles it.
    ready = true;
    calls.length = 0;
    await recordOutcome({ ...deps(), log: (l) => lines.push(l) });
    expect(calls).toContain('reconcile:2026-12-22:close');
    const rows = await store.sql`
      select day::text, snapshot, columns_differ, champion_flags, reason from lab.outlook_reconcile`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { day: '2026-12-22', snapshot: 'close', columns_differ: 2, champion_flags: 1, reason: null },
    ]);
    expect(lines.join('\n')).toMatch(/moved over 2 points/);

    // Kept, never redone; the record refuses a change.
    calls.length = 0;
    await recordOutcome(deps());
    expect(calls.filter((c) => c.startsWith('reconcile'))).toEqual([]);
    await expect(store.sql`delete from lab.outlook_reconcile`).rejects.toThrow(/append-only/);

    expect(await reconcileMonth(store.sql, '2026-12')).toBe(
      'Reconciled 1 snapshot(s) in 2026-12: 1 with input columns that changed (2 quote vs publisher); ' +
        'champion moved over 2 points on 1 (2026-12-22 close).',
    );
    expect(await reconcileMonth(store.sql, '2027-01')).toBe(
      'Reconciled 0 snapshot(s) in 2027-01: 0 with input columns that changed; champion moved over 2 points on 0.',
    );
  });
});
