import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StageResult } from '../src/lab-outlook';
import {
  arrivalLog,
  awakeWindow,
  newOutlookClockState,
  noteArrivals,
  outlookClockSeen,
  outlookTick,
  type OutlookClockDeps,
} from '../src/lab-outlook-clock';
import { localDatabase } from '../src/features';
import { LAB_SCHEMA } from '../src/lab';
import { LAB_FORMER_SCHEMA } from '../src/lab-former';
import { LAB_INDEX_SCHEMA } from '../src/lab-index';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * The index outlook's clock (spec §4, §9; reading 30; owner, 2026-12-18): the
 * snapshots in their hours (the overnight number from 15:50, reading 62), outcomes as closes arrive, the Mac held awake
 * over the trading day, and every missed snapshot noted once with its reason.
 */

// The week of Tuesday 2027-01-12; New York is on winter time (UTC-5): open 14:30Z, close 21:00Z.
const at = (iso: string) => new Date(iso);

describe('holding the Mac awake', () => {
  it('runs from 08:58 to 21:45 New York on trading days', () => {
    expect(awakeWindow(at('2027-01-12T13:57:59Z'))).toBeUndefined();
    expect(awakeWindow(at('2027-01-12T13:58:00Z'))).toEqual({
      from: Date.parse('2027-01-12T13:58:00Z'),
      until: Date.parse('2027-01-13T02:45:00Z'),
    });
    expect(awakeWindow(at('2027-01-13T02:44:59Z'))).toBeDefined();
    expect(awakeWindow(at('2027-01-13T02:45:00Z'))).toBeUndefined();
    // A Saturday; and Christmas Eve 2026, which closes at 13:00 with the same latest time.
    expect(awakeWindow(at('2027-01-16T16:00:00Z'))).toBeUndefined();
    expect(awakeWindow(at('2026-12-24T16:00:00Z'))?.until).toBe(Date.parse('2026-12-25T02:45:00Z'));
  });
});

const index = (name: 'spx' | 'ndx', preopen: boolean) => ({
  index: name,
  predictions: [
    { label: 'cc', source: 'base', pUp: 0.54 },
    { label: 'oc', source: 'base', pUp: 0.52 },
    ...(preopen ? [] : [{ label: 'co', source: 'base', pUp: 0.57 }]),
  ],
  setups: [],
  vix: 20.38,
  impliedMove: preopen ? 0.004 : null,
  coverage: preopen ? 0.93 : null,
  rebuiltClose: false,
});

const snapshotResult = (day: string, snapshot: 'preopen'): StageResult => ({
  ready: true,
  push: {
    day,
    snapshot,
    frozenAt: '2027-01-12T21:44:31.000Z',
    version: 'baselines-2027-01-c4',
    codeVersion: 'index-outlook 4',
    indexes: [index('spx', snapshot === 'preopen'), index('ndx', snapshot === 'preopen')],
  },
  version: {
    version: 'baselines-2027-01-c4',
    code_version: 'index-outlook 4',
    fit_through: '2026-12-31',
    indexes: {},
  },
  features: {},
  context: {},
});

const precloseResult = (day: string): StageResult => ({
  ready: true,
  push: {
    day,
    snapshot: 'preclose',
    frozenAt: '2027-01-12T20:50:32.000Z',
    version: 'preclose-1-0123456789ab',
    codeVersion: 'index-outlook-preclose 1',
    indexes: (['spx', 'ndx'] as const).map((name) => ({
      ...index(name, false),
      predictions: [{ label: 'co', source: 'base', pUp: 0.57 }],
      headline: [{ label: 'co', source: 'base' }],
      vix: null,
    })),
  },
  version: {
    version: 'preclose-1-0123456789ab',
    code_version: 'index-outlook-preclose 1',
    fit_through: '2024-12-31',
  },
  features: {},
  context: {},
});

const outcomeResult = (day: string, rebuilt: boolean): StageResult => ({
  ready: true,
  push: {
    day,
    outcomes: [
      { index: 'spx', cc: 0.004, co: 0.001, oc: 0.003, rebuiltClose: rebuilt },
      { index: 'ndx', cc: -0.002, co: -0.001, oc: -0.001, rebuiltClose: rebuilt },
    ],
    codeVersion: 'index-outlook 4',
  },
  detail: {},
});

const isRoot = process.getuid?.() === 0;
const port = await freePort();
let dir: string;
let store: LocalStore;

describe.skipIf(isRoot)('the clock on the host', () => {
  const pushes: { kind: string; key: string }[] = [];
  const stageCalls: string[] = [];
  const lines: string[] = [];
  const holds: number[] = [];
  let stops = 0;
  let stage: (stage: string, args: { day: string; snapshot?: string }) => StageResult;
  let readFiles: NonNullable<OutlookClockDeps['readFiles']> = async () => [];
  let now = at('2027-01-12T15:00:00Z');
  let admin = true;
  const deps = (): OutlookClockDeps => ({
    sql: store.sql,
    client: {
      push: async (kind, key) => {
        pushes.push({ kind, key });
        return {
          pushId: `00000000-0000-4000-8000-${String(pushes.length).padStart(12, '0')}`,
          duplicate: false,
        };
      },
    },
    ask: async <T>() => {
      if (!admin) throw new Error('Only a platform admin may ask for the pre-open calls');
      return { entries: [], snapshots: [] } as T;
    },
    stage: async (name, args) => {
      stageCalls.push(`${name}:${args.day}:${args.snapshot ?? ''}${args.late ? ':late' : ''}`);
      return stage(name, args);
    },
    now: () => now,
    log: (l) => lines.push(l),
    holdAwake: (seconds) => {
      holds.push(Math.round(seconds));
      return { stop: () => void stops++ };
    },
    readFiles: (sql, only) => readFiles(sql, only),
  });
  const close = async (series: string, day: string, value: number, source: string) => {
    await store.sql`
      insert into lab.index_series (series, day, value, first_value, source)
      values (${series}, ${day}::date, ${value}, ${value}, ${source})
      on conflict (series, day) do update set source = excluded.source`;
  };
  let state = newOutlookClockState();
  const tick = async (iso: string) => {
    now = at(iso);
    await outlookTick(deps(), state);
  };
  const missed = () =>
    store.sql<{ day: string; snapshot: string; reason: string }[]>`
      select day::text, snapshot, reason from lab.outlook_missed order by day, snapshot`;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-outlook-clock-'));
    await chmod(dir, 0o700);
    store = await startLocalStore({ home: join(dir, 'home'), port, password: 'test-password' });
    // As in the companion: drizzle shares this connection and swaps its date serializers and
    // parsers, so a Date parameter is refused and timestamps come back as text (Mac, 2026-12-18).
    localDatabase(store.sql);
    for (const statement of [
      'CREATE SCHEMA IF NOT EXISTS lab',
      ...LAB_SCHEMA,
      ...LAB_FORMER_SCHEMA,
      ...LAB_INDEX_SCHEMA,
    ])
      await store.sql.unsafe(statement);
  }, 120_000);
  afterAll(async () => {
    await store?.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it('does nothing on a computer the server does not answer, and says so once', async () => {
    admin = false;
    const other = newOutlookClockState();
    await outlookTick(deps(), other);
    now = at('2027-01-12T16:30:00Z');
    await outlookTick(deps(), other);
    expect(other.enabled).toBe(false);
    expect(holds).toHaveLength(0);
    expect(lines).toEqual([
      'index outlook: not run on this computer: Only a platform admin may ask for the pre-open calls',
    ]);
    admin = true;
    lines.length = 0;
    await store.sql`delete from lab.outlook_clock`;
    now = at('2027-01-12T15:00:00Z');
  });

  it('holds the Mac awake once for the rest of the trading day', async () => {
    await tick('2027-01-12T15:00:00Z');
    await tick('2027-01-12T15:00:30Z');
    // Until 21:45 at the latest; let go earlier once the session is scored.
    expect(holds).toEqual([11 * 3600 + 45 * 60]);
    expect(stops).toBe(0);
    expect(stageCalls).toHaveLength(0);
    expect(await missed()).toHaveLength(0);
    expect((await outlookClockSeen(store.sql))?.toISOString()).toBe('2027-01-12T15:00:30.000Z');
  });

  it('makes the overnight number for the next session at 15:50, trying at every look until it is in', async () => {
    await tick('2027-01-12T20:49:30Z');
    expect(stageCalls).toHaveLength(0);
    stage = () => ({ ready: false, reason: 'No pre-close fit on this computer' });
    await tick('2027-01-12T20:50:00Z');
    stage = (_, a) => precloseResult(a.day);
    await tick('2027-01-12T20:50:30Z');
    await tick('2027-01-12T20:51:00Z');
    expect(stageCalls).toEqual(['snapshot:2027-01-13:preclose', 'snapshot:2027-01-13:preclose']);
    expect(pushes).toEqual([
      { kind: 'index_outlook_snapshot', key: 'outlook:2027-01-13:preclose' },
    ]);
    expect(lines).toEqual([
      'index outlook: 2027-01-13 preclose snapshot waits: No pre-close fit on this computer',
      'index outlook: 2027-01-13 preclose snapshot frozen at 12 Jan, 15:50 New York time (1 min after 15:50, with the data held then), sent',
    ]);
    // Nothing is noted for Tuesday itself: the clock did not run before Monday's close.
    await tick('2027-01-12T21:00:00Z');
    expect(await missed()).toHaveLength(0);
    // The next test starts afresh.
    stageCalls.length = 0;
    pushes.length = 0;
    lines.length = 0;
  });

  it('makes no evening snapshot any more (reading 64), and lets the Mac sleep with nothing to score', async () => {
    stage = (_, a) => snapshotResult(a.day, 'preopen');
    // 2027-01-12 had no snapshot of its own, so nothing is left to do after 16:31.
    await tick('2027-01-12T21:30:30Z');
    expect(stops).toBe(0);
    await tick('2027-01-12T21:31:00Z');
    expect(lines).toEqual([
      "index outlook: the day's work is done (2027-01-12 had no snapshot to score); the Mac may sleep again",
    ]);
    expect(stops).toBe(1);
    // All closes held: at 21:30, and until the next morning, nothing is started or sent.
    for (const series of ['spx', 'ndx', 'vix']) await close(series, '2027-01-12', 100, 'quote');
    for (const iso of ['2027-01-13T02:30:00Z', '2027-01-13T02:32:00Z', '2027-01-13T08:00:00Z'])
      await tick(iso);
    expect(stageCalls).toHaveLength(0);
    expect(pushes).toHaveLength(0);
    expect(lines).toHaveLength(1);
    // Each input was first held at the look after it was stored.
    const arrived = await store.sql<{ input: string; held_at: string }[]>`
      select input, to_char(held_at at time zone 'UTC', 'HH24:MI:SS') as held_at
        from lab.outlook_input_arrival where day = '2027-01-12' order by input`;
    expect(arrived.map((r) => ({ ...r }))).toEqual(
      ['ndx_quote', 'spx_quote', 'vix_quote'].map((input) => ({ input, held_at: '02:30:00' })),
    );
  });

  it('notes each input once, when it is first held', async () => {
    await close('baa10y', '2027-01-08', 1.71, 'fred');
    await close('t10y2y', '2027-01-11', 0.21, 'fred');
    await close('spx', '2027-01-11', 5900, 'cboe');
    expect(
      (await noteArrivals(store.sql, '2027-01-11', at('2027-01-11T23:00:00Z'))).sort(),
    ).toEqual(['baa10y_prior', 'spx', 't10y2y']); // BAA10Y dated Friday 2027-01-08, the session before
    // Noted once.
    expect(await noteArrivals(store.sql, '2027-01-11', at('2027-01-11T23:30:00Z'))).toEqual([]);
    // For Tuesday, Monday's T10Y2Y is the one dated the session before.
    expect(await noteArrivals(store.sql, '2027-01-12', at('2027-01-12T23:30:00Z'))).toEqual([
      't10y2y_prior',
    ]);
  });

  it('reports the arrival log with the freeze and the official files in hand at it', async () => {
    // Wednesday 2027-03-10 (still winter time, UTC-5); its evening snapshot is for the 11th.
    await close('ndx', '2027-03-10', 21000, 'nasdaq');
    // Held already at the first look after a restart (21:05 New York): arrival time unknown.
    await noteArrivals(store.sql, '2027-03-10', at('2027-03-11T02:05:00Z'), true);
    await close('vix', '2027-03-10', 17.4, 'cboe');
    await noteArrivals(store.sql, '2027-03-10', at('2027-03-11T02:12:00Z'));
    await close('spx', '2027-03-10', 6000, 'cboe');
    await noteArrivals(store.sql, '2027-03-10', at('2027-03-11T02:40:00Z'));
    await store.sql`
      insert into lab.outlook_snapshot (day, snapshot, frozen_at, version, code_version, push, features, context, run)
      values ('2027-03-11', 'close', '2027-03-11T02:30:05Z'::timestamptz, 'v', 'c', '{}', '{}', '{}', '{}')`;
    const [d] = await arrivalLog(store.sql, '2027-03-10', at('2027-03-11T14:11:00Z'));
    expect(d).toEqual({
      day: '2027-03-10',
      frozenAt: '21:30',
      inputs: { ndx: 'in at start', vix: '21:12', spx: '21:40' },
      // The NDX row was in before the freeze (the look after the start was at 21:05).
      officialAtFreeze: { spx: false, ndx: true, vix: true, skew: false },
      // All but SKEW were held by the next morning's 09:10 run.
      officialAtPreopen: { spx: true, ndx: true, vix: true, skew: false },
    });
    const [early] = await arrivalLog(store.sql, '2027-03-10', at('2027-03-11T14:09:00Z'));
    expect(early?.officialAtPreopen.skew).toBeNull();
    const after = await store.sql<{ input: string; after_start: boolean }[]>`
      select input, after_start from lab.outlook_input_arrival where day = '2027-03-10' order by input`;
    expect(after.map((r) => ({ ...r }))).toEqual([
      { input: 'ndx', after_start: true },
      { input: 'spx', after_start: false },
      { input: 'vix', after_start: false },
    ]);
  });

  it('tries the pre-open snapshot from 09:10 and notes it as missed at the open, with what it waited for', async () => {
    stage = () => ({ ready: false, reason: 'No pre-market summaries for 2027-01-13 yet' });
    await tick('2027-01-13T14:09:30Z');
    expect(stageCalls).toHaveLength(0);
    await tick('2027-01-13T14:10:00Z');
    await tick('2027-01-13T14:11:00Z');
    await tick('2027-01-13T14:12:00Z');
    expect(stageCalls).toEqual(['snapshot:2027-01-13:preopen', 'snapshot:2027-01-13:preopen']);
    await tick('2027-01-13T14:29:00Z');
    expect(await missed()).toHaveLength(0);
    await tick('2027-01-13T14:30:00Z');
    await tick('2027-01-13T14:30:30Z');
    // The overnight number for the 13th was frozen, and no evening one is owed: one miss, once.
    expect((await missed()).map((m) => ({ ...m }))).toEqual([
      {
        day: '2027-01-13',
        snapshot: 'preopen',
        reason: 'Not ready by the open: No pre-market summaries for 2027-01-13 yet',
      },
    ]);
    expect(stageCalls).toHaveLength(3);
  });

  it('records a session first on the rebuilt close and again when the official closes are held', async () => {
    for (const series of ['spx', 'ndx', 'vix']) await close(series, '2027-01-13', 100, 'quote');
    stage = (name, a) =>
      name === 'outcome' ? outcomeResult(a.day, true) : snapshotResult(a.day, 'preopen');
    const before = stageCalls.length;
    await tick('2027-01-13T21:31:00Z');
    // Wednesday's outcome from 16:31.
    expect(stageCalls.slice(before)).toEqual(['outcome:2027-01-13:']);
    expect(pushes.at(-1)).toEqual({
      kind: 'index_outlook_outcome',
      key: 'outlook-outcome:2027-01-13:spx-rebuilt,ndx-rebuilt',
    });
    // Quotes are not official closes: the outcome is not run again for them.
    await tick('2027-01-13T21:47:00Z');
    expect(stageCalls).toHaveLength(before + 1);
    // The publishers' rows arrive for both days.
    await close('spx', '2027-01-12', 100, 'cboe');
    await close('ndx', '2027-01-12', 100, 'fred');
    await close('spx', '2027-01-13', 100, 'cboe');
    await close('ndx', '2027-01-13', 100, 'fred');
    stage = (_, a) => outcomeResult(a.day, false);
    await tick('2027-01-13T22:03:00Z');
    expect(stageCalls.at(-1)).toBe('outcome:2027-01-13:');
    expect(stageCalls).toHaveLength(before + 2);
    expect(pushes.at(-1)?.key).toBe('outlook-outcome:2027-01-13:spx-official,ndx-official');
    const rows = await store.sql`
      select index_id, rebuilt_close from lab.outlook_outcome where day = '2027-01-13'`;
    expect(rows).toHaveLength(4);
    // Final: nothing more is run for that session, and nothing at 21:30.
    await tick('2027-01-13T22:19:00Z');
    expect(stageCalls).toHaveLength(before + 2);
    await tick('2027-01-14T02:30:00Z');
    expect(stageCalls).toHaveLength(before + 2);
  });

  it('after time away, notes each snapshot it missed with when it was last running', async () => {
    await tick('2027-01-14T03:10:00Z');
    // The Mac is off until Friday 10:00 New York; the companion starts again.
    state = newOutlookClockState();
    stage = () => ({ ready: false, reason: 'not asked' });
    await tick('2027-01-15T15:00:00Z');
    await tick('2027-01-15T15:00:30Z');
    const away =
      'The companion was not running from 13 Jan, 22:10 to 15 Jan, 10:00 New York time (asleep, switched off or stopped)';
    expect(
      (await missed())
        .filter((m) => m.day > '2027-01-13')
        .map((m) => [m.day, m.snapshot, m.reason]),
    ).toEqual([
      // The test's own jump over Wednesday's close.
      [
        '2027-01-14',
        'preclose',
        away.replace('13 Jan, 22:10 to 15 Jan, 10:00', '13 Jan, 09:30 to 13 Jan, 16:31'),
      ],
      ['2027-01-14', 'preopen', away],
      ['2027-01-15', 'preclose', away],
      ['2027-01-15', 'preopen', away],
    ]);
  });

  it('keeps the Mac awake until the session is scored, and at most until 21:45', async () => {
    // Wednesday 2027-01-20: a pre-open snapshot, so the session must be scored before the Mac may sleep.
    state = newOutlookClockState();
    const from = lines.length;
    const awake = () => lines.slice(from).filter((l) => /day's work|awake hold/.test(l));
    const notYet = (name: string, a: { day: string; snapshot?: string }): StageResult =>
      name === 'snapshot'
        ? snapshotResult(a.day, 'preopen')
        : { ready: false, reason: 'bars not in yet' };
    for (const day of ['2027-01-19', '2027-01-20', '2027-01-21'])
      for (const series of ['spx', 'ndx', 'vix']) await close(series, day, 100, 'cboe');
    stage = notYet;
    await tick('2027-01-20T14:12:00Z');
    const held = stops;
    // 16:31: the session's outcome is not ready yet.
    await tick('2027-01-20T21:31:00Z');
    expect(stageCalls).toContain('outcome:2027-01-20:');
    expect(awake()).toHaveLength(0);
    expect(stops).toBe(held);
    // Tried every two minutes while held; at 16:33 it is scored and the Mac may sleep.
    stage = (name, a) =>
      name === 'outcome' ? outcomeResult(a.day, true) : snapshotResult(a.day, 'preopen');
    await tick('2027-01-20T21:33:00Z');
    expect(awake()).toEqual([
      "index outlook: the day's work is done (2027-01-20 scored); the Mac may sleep again",
    ]);
    expect(stops).toBe(held + 1);
    // Not held again that day.
    const count = holds.length;
    await tick('2027-01-20T21:40:00Z');
    expect(holds).toHaveLength(count);

    // Thursday: the outcome never becomes ready; at 21:45 the hold ends and says what is owed.
    stage = notYet;
    await tick('2027-01-21T14:12:00Z');
    await tick('2027-01-21T21:31:00Z');
    await tick('2027-01-22T02:30:00Z');
    await tick('2027-01-22T02:44:30Z');
    expect(awake()).toHaveLength(1);
    await tick('2027-01-22T02:45:00Z');
    expect(awake().at(-1)).toBe(
      'index outlook: the awake hold ended at its latest time with the outcome of 2027-01-21 still owed; it is tried again whenever the Mac is awake',
    );
  });

  it('a session without its overnight number is noted at the close, with the reason; half days at 12:50', async () => {
    // Friday 2027-11-26 closes at 13:00 (18:00Z); the next session is Monday.
    state = newOutlookClockState();
    stage = () => ({ ready: false, reason: 'No pre-close fit on this computer' });
    const from = stageCalls.length;
    await tick('2027-11-26T17:49:30Z');
    await tick('2027-11-26T17:50:00Z');
    await tick('2027-11-26T17:59:30Z');
    expect(stageCalls.slice(from)).toEqual([
      'snapshot:2027-11-29:preclose',
      'snapshot:2027-11-29:preclose',
    ]);
    const mine = async () =>
      (await missed()).filter((m) => m.day === '2027-11-29').map((m) => [m.snapshot, m.reason]);
    expect(await mine()).toEqual([]);
    await tick('2027-11-26T18:00:00Z');
    await tick('2027-11-26T18:00:30Z');
    expect(await mine()).toEqual([
      ['preclose', 'Not ready by the close of 2027-11-26: No pre-close fit on this computer'],
    ]);
  });

  it('a computer that ran the clock before the pre-close run was added owes it from then on only', async () => {
    await store.sql`update lab.outlook_clock set preclose_since = null`;
    state = newOutlookClockState();
    stage = () => ({ ready: false, reason: 'not asked' });
    await tick('2027-12-01T23:00:00Z');
    expect((await missed()).filter((m) => m.day === '2027-12-02')).toEqual([]);
    await tick('2027-12-02T21:00:30Z');
    expect((await missed()).filter((m) => m.day === '2027-12-03').map((m) => m.snapshot)).toEqual([
      'preclose',
    ]);
    // Kept over a restart.
    const [row] = await store.sql<{ since: string }[]>`
      select to_char(preclose_since at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as since
        from lab.outlook_clock`;
    expect(row?.since).toBe('2027-12-01 23:00');
  });

  it("looks at the record's backup every five minutes, and logs a standing problem once", async () => {
    const results = [
      { status: 'copied', note: 'copied to the drive (12 rows)' },
      { status: 'unchanged', note: 'no change' },
      { status: 'skipped', note: 'the drive is not there' },
      { status: 'skipped', note: 'the drive is not there' },
    ];
    let calls = 0;
    const withBackup = () => ({ ...deps(), backup: async () => results[calls++] ?? results[3]! });
    const mine = newOutlookClockState();
    const from = lines.length;
    for (const iso of [
      '2027-01-15T15:10:00Z',
      '2027-01-15T15:12:00Z', // too soon: not looked at
      '2027-01-15T15:15:00Z',
      '2027-01-15T15:20:00Z',
      '2027-01-15T15:25:00Z',
    ]) {
      now = at(iso);
      await outlookTick(withBackup(), mine);
    }
    expect(calls).toBe(4);
    expect(lines.slice(from).filter((l) => l.includes('backup'))).toEqual([
      'index outlook backup: copied to the drive (12 rows)',
      'index outlook backup: the drive is not there',
    ]);
  });

  it('fetches the official files at night and again in the early morning while one is missing (reading 64)', async () => {
    // Tuesday 2027-03-02; New York is on winter time (UTC-5).
    const day = '2027-03-02';
    const reads: string[] = [];
    let posted: string[] = [];
    readFiles = async (_, only) => {
      reads.push(`${now.toISOString().slice(11, 16)} ${only?.join(',') ?? 'all'}`);
      const results = [];
      for (const series of only ?? []) {
        if (posted.includes(series))
          await close(series, day, 100, series === 'ndx' ? 'fred' : 'cboe');
        results.push({
          series,
          rows: 0,
          added: 0,
          changed: 0,
          last: null,
          ...(series === 'ndx' && !posted.includes('ndx') ? { error: 'FRED answered 403' } : {}),
        });
      }
      return results;
    };
    stage = () => ({ ready: false, reason: 'not in this test' });
    state = newOutlookClockState();
    const calls = stageCalls.length;
    const from = lines.length;
    // A quote is not the official close.
    await close('vix', day, 99, 'quote');
    await tick('2027-03-03T01:59:30Z');
    expect(reads).toEqual([]);
    await tick('2027-03-03T02:00:00Z');
    await tick('2027-03-03T02:14:30Z');
    posted = ['spx', 'vix', 'skew'];
    await tick('2027-03-03T02:15:00Z');
    // Only what is missing is asked for again; NDX is posted near midnight.
    await tick('2027-03-03T05:15:00Z');
    await tick('2027-03-03T06:59:30Z');
    // Nothing between 02:00 and 07:00 New York.
    await tick('2027-03-03T07:15:00Z');
    await tick('2027-03-03T11:59:30Z');
    posted = ['ndx'];
    await tick('2027-03-03T12:00:00Z');
    await tick('2027-03-03T12:15:00Z');
    expect(reads).toEqual([
      '02:00 spx,ndx,vix,skew',
      '02:15 spx,ndx,vix,skew',
      '05:15 ndx',
      '06:59 ndx',
      '12:00 ndx',
    ]);
    const said = lines.slice(from).filter((l) => l.includes('official'));
    expect(said).toContain(
      'index outlook: official close of 2027-03-02 held for spx, vix, skew; still missing: ndx',
    );
    expect(said).toContain('index outlook: official files not read: ndx: FRED answered 403');
    expect(said.at(-1)).toBe('index outlook: official close of 2027-03-02 held for ndx');
    // Nothing is computed, and each arrival is in the log.
    expect(stageCalls).toHaveLength(calls);
    const [log] = await arrivalLog(store.sql, day, at('2027-03-03T14:11:00Z'));
    expect(log).toMatchObject({
      day,
      frozenAt: null,
      inputs: { spx: '21:15', vix: '21:15', skew: '21:15', ndx: '07:00' },
      officialAtPreopen: { spx: true, ndx: true, vix: true, skew: true },
    });
    readFiles = async () => [];
  });

  it('waits for a late VIX close until 09:20, then sends the pre-open numbers without it (reading 64)', async () => {
    const day = '2027-03-03';
    await store.sql`delete from lab.index_series where series = 'vix' and day = '2027-03-02'`;
    stage = (_, a) => snapshotResult(a.day, 'preopen');
    const calls = stageCalls.length;
    const sent = pushes.length;
    await tick('2027-03-03T14:10:00Z');
    await tick('2027-03-03T14:19:30Z');
    expect(stageCalls).toHaveLength(calls);
    expect(lines.at(-1)).toBe(
      'index outlook: 2027-03-03 preopen snapshot waits: Waiting for the VIX close for 2027-03-02',
    );
    await tick('2027-03-03T14:21:30Z');
    expect(stageCalls.slice(calls)).toEqual([`snapshot:${day}:preopen:late`]);
    expect(pushes.slice(sent)).toEqual([
      { kind: 'index_outlook_snapshot', key: `outlook:${day}:preopen` },
    ]);
    // Sent before the open: not missed.
    await tick('2027-03-03T14:30:00Z');
    expect((await missed()).filter((m) => m.day === day && m.snapshot === 'preopen')).toEqual([]);
  });

  it('owes an evening snapshot up to the session of 2026-12-28, and none after it', async () => {
    // The last evening run was due at 21:30 on Christmas Eve, for Monday. Say it did not happen:
    // the companion was last running at 18:00 that day and starts again on Tuesday the 29th.
    stage = () => ({ ready: false, reason: 'not asked' });
    const mine = newOutlookClockState();
    mine.startedAt = at('2026-12-26T19:00:00Z');
    mine.precloseSince = at('2027-01-01T00:00:00Z');
    mine.lastSeen = at('2026-12-24T23:00:00Z');
    now = at('2026-12-29T15:00:00Z');
    await outlookTick(deps(), mine);
    expect((await missed()).filter((m) => m.day < '2027').map((m) => [m.day, m.snapshot])).toEqual([
      ['2026-12-28', 'close'],
      ['2026-12-28', 'preopen'],
      ['2026-12-29', 'preopen'],
    ]);
  });

  it('keeps what stopped a run as the reason of its miss', async () => {
    state = newOutlookClockState();
    stage = (name) => {
      if (name !== 'snapshot') return { ready: false, reason: 'not asked here' };
      throw new Error('The outlook stage stopped: out of memory');
    };
    // From 09:20 on no late close is waited for.
    await tick('2027-03-09T14:19:00Z');
    await expect(tick('2027-03-09T14:21:00Z')).rejects.toThrow('out of memory');
    await tick('2027-03-09T14:21:30Z');
    await tick('2027-03-09T14:29:15Z').catch(() => undefined);
    await tick('2027-03-09T14:29:45Z');
    await tick('2027-03-09T14:30:00Z');
    const miss = (await missed()).find((m) => m.day === '2027-03-09' && m.snapshot === 'preopen');
    expect(miss?.reason).toBe('Not ready by the open: The outlook stage stopped: out of memory');
  });
});
