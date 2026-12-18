import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StageResult } from '../src/lab-outlook';
import {
  awakeWindow,
  newOutlookClockState,
  outlookClockSeen,
  outlookTick,
  type OutlookClockDeps,
} from '../src/lab-outlook-clock';
import { localDatabase } from '../src/features';
import { LAB_INDEX_SCHEMA } from '../src/lab-index';
import { startLocalStore, type LocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * The index outlook's clock (spec §4, §9; reading 30; owner, 2026-12-18): the
 * two snapshots in their hours, outcomes as closes arrive, the Mac held awake
 * over the trading day, and every missed snapshot noted once with its reason.
 */

// The week of Tuesday 2027-01-12; New York is on winter time (UTC-5): open 14:30Z, close 21:00Z.
const at = (iso: string) => new Date(iso);

describe('holding the Mac awake', () => {
  it('runs from 08:58 to at most four hours after the close on trading days', () => {
    expect(awakeWindow(at('2027-01-12T13:57:59Z'))).toBeUndefined();
    expect(awakeWindow(at('2027-01-12T13:58:00Z'))).toEqual({
      from: Date.parse('2027-01-12T13:58:00Z'),
      until: Date.parse('2027-01-13T01:00:00Z'),
    });
    expect(awakeWindow(at('2027-01-13T00:59:59Z'))).toBeDefined();
    expect(awakeWindow(at('2027-01-13T01:00:00Z'))).toBeUndefined();
    // A Saturday; and Christmas Eve 2026, which closes at 13:00.
    expect(awakeWindow(at('2027-01-16T16:00:00Z'))).toBeUndefined();
    expect(awakeWindow(at('2026-12-24T16:00:00Z'))?.until).toBe(Date.parse('2026-12-24T22:00:00Z'));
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

const snapshotResult = (day: string, snapshot: 'close' | 'preopen'): StageResult => ({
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
      stageCalls.push(`${name}:${args.day}:${args.snapshot ?? ''}`);
      return stage(name, args);
    },
    now: () => now,
    log: (l) => lines.push(l),
    holdAwake: (seconds) => {
      holds.push(Math.round(seconds));
      return { stop: () => void stops++ };
    },
    readFiles: async () => undefined,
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
    for (const statement of LAB_INDEX_SCHEMA) await store.sql.unsafe(statement);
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
    // Until 20:00 at the latest; let go earlier once the evening's work is done.
    expect(holds).toEqual([10 * 3600]);
    expect(stops).toBe(0);
    expect(stageCalls).toHaveLength(0);
    expect(await missed()).toHaveLength(0);
    expect((await outlookClockSeen(store.sql))?.toISOString()).toBe('2027-01-12T15:00:30.000Z');
  });

  it('starts the evening snapshot at 16:31, waits for the closes until 16:44, then takes the rebuild', async () => {
    await tick('2027-01-12T21:30:30Z');
    expect(lines).toHaveLength(0);
    // 16:31: no VIX close yet. The stage is not started for that.
    await tick('2027-01-12T21:31:00Z');
    expect(lines).toEqual([
      'index outlook: 2027-01-13 close snapshot waits: The VIX close for 2027-01-12 has not arrived',
    ]);
    // Tried again after two minutes, not every tick.
    await tick('2027-01-12T21:31:30Z');
    await close('vix', '2027-01-12', 18.4, 'quote');
    await tick('2027-01-12T21:32:30Z');
    expect(lines).toHaveLength(1);
    await tick('2027-01-12T21:33:00Z');
    expect(lines.at(-1)).toBe(
      'index outlook: 2027-01-13 close snapshot waits: Waiting for the SPX and NDX close for 2027-01-12',
    );
    expect(stageCalls).toHaveLength(0);
    // 16:44: the member rebuild stands in for the closes still missing.
    stage = (_, a) => snapshotResult(a.day, 'close');
    await tick('2027-01-12T21:43:00Z');
    expect(stageCalls).toHaveLength(0);
    await tick('2027-01-12T21:45:00Z');
    expect(stageCalls).toEqual(['snapshot:2027-01-13:close']);
    expect(pushes).toEqual([{ kind: 'index_outlook_snapshot', key: 'outlook:2027-01-13:close' }]);
    expect(lines.at(-2)).toBe(
      'index outlook: 2027-01-13 close snapshot frozen at 12 Jan, 16:45 New York time (15 min after 16:30, with the data held then), sent',
    );
    // 2027-01-12 had no snapshot of its own, so nothing is left to score: the Mac may sleep.
    expect(lines.at(-1)).toBe(
      "index outlook: the evening's work is done (snapshot for 2027-01-13 frozen at 12 Jan, 16:44 New York time); the Mac may sleep again",
    );
    expect(stops).toBe(1);
    // Frozen once: later looks start nothing.
    await tick('2027-01-12T21:48:00Z');
    await tick('2027-01-13T03:00:00Z');
    expect(stageCalls).toHaveLength(1);
    expect(pushes).toHaveLength(1);
  });

  it('tries the pre-open snapshot from 09:10 and notes it as missed at the open, with what it waited for', async () => {
    stage = () => ({ ready: false, reason: 'No pre-market summaries for 2027-01-13 yet' });
    await tick('2027-01-13T14:09:30Z');
    expect(stageCalls).toHaveLength(1);
    await tick('2027-01-13T14:10:00Z');
    await tick('2027-01-13T14:11:00Z');
    await tick('2027-01-13T14:12:00Z');
    expect(stageCalls.slice(1)).toEqual([
      'snapshot:2027-01-13:preopen',
      'snapshot:2027-01-13:preopen',
    ]);
    await tick('2027-01-13T14:29:00Z');
    expect(await missed()).toHaveLength(0);
    await tick('2027-01-13T14:30:00Z');
    await tick('2027-01-13T14:30:30Z');
    // The evening snapshot for the 13th was frozen: only the pre-open one is missed, once.
    expect((await missed()).map((m) => ({ ...m }))).toEqual([
      {
        day: '2027-01-13',
        snapshot: 'preopen',
        reason: 'Not ready by the open: No pre-market summaries for 2027-01-13 yet',
      },
    ]);
    expect(stageCalls).toHaveLength(4);
  });

  it('records a session first on the rebuilt close and again when the official closes are held', async () => {
    for (const series of ['spx', 'ndx', 'vix']) await close(series, '2027-01-13', 100, 'quote');
    stage = (name, a) =>
      name === 'outcome' ? outcomeResult(a.day, true) : snapshotResult(a.day, 'close');
    const before = stageCalls.length;
    await tick('2027-01-13T21:31:00Z');
    // Thursday's evening snapshot (closes from quotes, no waiting), then Wednesday's outcome.
    expect(stageCalls.slice(before)).toEqual(['snapshot:2027-01-14:close', 'outcome:2027-01-13:']);
    expect(pushes.at(-1)).toEqual({
      kind: 'index_outlook_outcome',
      key: 'outlook-outcome:2027-01-13:spx-rebuilt,ndx-rebuilt',
    });
    // Quotes are not official closes: the outcome is not run again for them.
    await tick('2027-01-13T21:47:00Z');
    expect(stageCalls).toHaveLength(before + 2);
    // The publishers' rows arrive for both days.
    await close('spx', '2027-01-12', 100, 'cboe');
    await close('ndx', '2027-01-12', 100, 'fred');
    await close('spx', '2027-01-13', 100, 'cboe');
    await close('ndx', '2027-01-13', 100, 'fred');
    stage = (_, a) => outcomeResult(a.day, false);
    await tick('2027-01-13T22:03:00Z');
    expect(stageCalls.at(-1)).toBe('outcome:2027-01-13:');
    expect(pushes.at(-1)?.key).toBe('outlook-outcome:2027-01-13:spx-official,ndx-official');
    const rows = await store.sql`
      select index_id, rebuilt_close from lab.outlook_outcome where day = '2027-01-13'`;
    expect(rows).toHaveLength(4);
    // Final: nothing more is run for that session.
    await tick('2027-01-13T22:19:00Z');
    expect(stageCalls).toHaveLength(before + 3);
  });

  it('after time away, notes each snapshot it missed with when it was last running', async () => {
    await tick('2027-01-13T22:10:00Z');
    // The Mac is off until Friday 10:00 New York; the companion starts again.
    state = newOutlookClockState();
    stage = () => ({ ready: false, reason: 'not asked' });
    await tick('2027-01-15T15:00:00Z');
    await tick('2027-01-15T15:00:30Z');
    const away =
      'The companion was not running from 13 Jan, 17:10 to 15 Jan, 10:00 New York time (asleep, switched off or stopped)';
    expect(
      (await missed())
        .filter((m) => m.day > '2027-01-13')
        .map((m) => [m.day, m.snapshot, m.reason]),
    ).toEqual([
      ['2027-01-14', 'preopen', away],
      ['2027-01-15', 'close', away],
      ['2027-01-15', 'preopen', away],
    ]);
  });

  it('keeps the Mac awake after the close until the session is scored, and at most until 20:00', async () => {
    // Wednesday 2027-01-20: a pre-open snapshot, so the session must be scored before the Mac may sleep.
    state = newOutlookClockState();
    const from = lines.length;
    const awake = () => lines.slice(from).filter((l) => /evening's work|awake hold/.test(l));
    const notYet = (name: string, a: { day: string; snapshot?: string }): StageResult =>
      name === 'snapshot'
        ? snapshotResult(a.day, a.snapshot as 'close' | 'preopen')
        : { ready: false, reason: 'bars not in yet' };
    for (const day of ['2027-01-19', '2027-01-20', '2027-01-21'])
      for (const series of ['spx', 'ndx', 'vix']) await close(series, day, 100, 'cboe');
    stage = notYet;
    await tick('2027-01-20T14:12:00Z');
    const held = stops;
    // 16:31: the evening snapshot freezes, but the session's outcome is not ready yet.
    await tick('2027-01-20T21:31:00Z');
    expect(stageCalls).toContain('outcome:2027-01-20:');
    expect(awake()).toHaveLength(0);
    expect(stops).toBe(held);
    // Tried every two minutes while held; at 16:33 it is ready, and the Mac may sleep.
    stage = (name, a) =>
      name === 'outcome' ? outcomeResult(a.day, true) : snapshotResult(a.day, 'close');
    await tick('2027-01-20T21:33:00Z');
    expect(awake()).toEqual([
      "index outlook: the evening's work is done (snapshot for 2027-01-21 frozen at 12 Jan, 16:44 New York time, 2027-01-20 scored); the Mac may sleep again",
    ]);
    expect(stops).toBe(held + 1);
    // Not held again that day.
    const count = holds.length;
    await tick('2027-01-20T21:40:00Z');
    expect(holds).toHaveLength(count);

    // Thursday: the outcome never becomes ready; at 20:00 the hold ends and says what is owed.
    stage = notYet;
    await tick('2027-01-21T14:12:00Z');
    await tick('2027-01-21T21:31:00Z');
    await tick('2027-01-22T00:59:30Z');
    expect(awake()).toHaveLength(1);
    await tick('2027-01-22T01:00:00Z');
    expect(awake().at(-1)).toBe(
      'index outlook: the awake hold ended at its latest time with the outcome of 2027-01-21 still owed; it is tried again whenever the Mac is awake',
    );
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
});
