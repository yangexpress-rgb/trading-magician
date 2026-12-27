import {
  addDays,
  nextTradingDay,
  nyDate,
  outlookResultLines,
  outlookShownNumbers,
  type OutlookOutcomePush,
  type OutlookSnapshotPush,
} from '@tm/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Transaction } from '../src/client';
import { companionHello, pairCompanion } from '../src/companion';
import {
  applyCompanionPushes,
  PUSH_SCHEMAS,
  queueCompanionPush,
  type CompanionPushKind,
} from '../src/companion-push';
import {
  outlookAwaitingResult,
  outlookReleasedOnceFrom,
  outlookResultHistory,
  outlookCallsOn,
  outlookCallsSince,
  outlookSnapshotsOn,
  recordOutlookCall,
} from '../src/index-outlook';
import { users } from '../src/schema';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * The owner's pre-open call (ML spec v1.4 §6b, N793, ADR 0214): entered by an
 * admin, stamped by the server, refused at or after the session's 09:30 New
 * York open, and frozen: no second call, no change, no delete.
 */

let t: TestDatabase;
let admin: string;
let member: string;

const asUser = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  return row!.id;
}

// A session ahead of the test's clock whose prior session has not closed yet either, whatever
// day the test runs on (three days ahead was a Sunday on Dec 24), and a date whose open has passed.
const ahead = nextTradingDay(nextTradingDay(nyDate(new Date())));
const passed = addDays(nyDate(new Date()), -1);

beforeAll(async () => {
  t = await createTestDatabase({ research: true });
  admin = await createUser('outlook-admin@example.com');
  member = await createUser('outlook-member@example.com');
  await t.owner.db.execute(sql`insert into platform_admin (user_id) values (${admin})`);
});

afterAll(async () => {
  await t?.drop();
});

describe('index outlook: the owner’s pre-open call (N793)', () => {
  it('stores an admin’s call with the server’s time', async () => {
    const before = Date.now();
    const { enteredAt } = await asUser(admin, (tx) =>
      recordOutlookCall(tx, {
        day: ahead,
        index: 'spx',
        direction: 'up',
        confidence: 70,
        reason: '  Oversold bounce  ',
      }),
    );
    expect(Date.parse(enteredAt)).toBeGreaterThanOrEqual(before - 5_000);
    await asUser(admin, (tx) =>
      recordOutlookCall(tx, { day: ahead, index: 'ndx', direction: 'down', confidence: 55 }),
    );
    const calls = await asUser(member, (tx) => outlookCallsOn(tx, ahead));
    expect(calls).toEqual([
      {
        day: ahead,
        index: 'spx',
        direction: 'up',
        confidence: 70,
        reason: 'Oversold bounce',
        enteredAt,
        revisions: 0,
      },
      expect.objectContaining({ index: 'ndx', direction: 'down', confidence: 55, reason: null }),
    ]);
  });

  it('lets a later entry replace the call until the open, keeping every entry (N794)', async () => {
    const first = (await asUser(member, (tx) => outlookCallsOn(tx, ahead))).find(
      (c) => c.index === 'spx',
    )!;
    expect(first.revisions).toBe(0);
    for (const confidence of [80, 60] as const)
      await asUser(admin, (tx) =>
        recordOutlookCall(tx, { day: ahead, index: 'spx', direction: 'down', confidence }),
      );
    const calls = await asUser(member, (tx) => outlookCallsOn(tx, ahead));
    expect(calls.map((c) => [c.index, c.direction, c.confidence, c.revisions])).toEqual([
      ['spx', 'down', 60, 2],
      ['ndx', 'down', 55, 0],
    ]);
    // The ML host gets the call that stands and every entry, oldest first.
    const answer = await outlookCallsSince(t.worker.db, ahead);
    expect(answer.calls.map((c) => [c.index, c.confidence, c.revisions])).toEqual([
      ['spx', 60, 2],
      ['ndx', 55, 0],
    ]);
    expect(
      answer.entries.filter((c) => c.index === 'spx').map((c) => [c.confidence, c.revisions]),
    ).toEqual([
      [70, 0],
      [80, 1],
      [60, 2],
    ]);
    expect(answer.entries[0]!.enteredAt).toBe(first.enteredAt);
  });

  it('refuses a late call and anyone but an admin', async () => {
    const call = { index: 'spx', direction: 'down', confidence: 80 } as const;
    await expect(
      asUser(admin, (tx) => recordOutlookCall(tx, { day: passed, ...call })),
    ).rejects.toThrow(/09:30 open has passed/);
    await expect(
      asUser(member, (tx) => recordOutlookCall(tx, { day: addDays(ahead, 1), ...call })),
    ).rejects.toThrow(/Only an admin/);
    // A confidence off the six steps never reaches the database.
    await expect(
      asUser(admin, (tx) =>
        recordOutlookCall(tx, { day: addDays(ahead, 1), ...call, confidence: 72 as 70 }),
      ),
    ).rejects.toThrow();
  });

  it('is frozen: no change and no delete, even by the owner role', async () => {
    await expect(
      t.owner.db.execute(sql`update index_outlook_call set confidence = 80`),
    ).rejects.toThrow();
    await expect(t.owner.db.execute(sql`delete from index_outlook_call`)).rejects.toThrow();
    // The app role cannot write the table directly at all.
    await expect(
      asUser(admin, (tx) =>
        tx.execute(sql`insert into index_outlook_call (day, index_id, direction, confidence)
                       values (${addDays(ahead, 2)}::date, 'spx', 'up', 60)`),
      ),
    ).rejects.toThrow();
    // The time is the server's whatever is sent.
    await t.owner.db.execute(
      sql`insert into index_outlook_call (day, index_id, direction, confidence, entered_at)
          values (${addDays(ahead, 2)}::date, 'spx', 'up', 60, '2001-01-01T00:00:00Z')`,
    );
    const { calls } = await outlookCallsSince(t.worker.db, ahead);
    expect(calls.map((c) => [c.day, c.index])).toEqual([
      [ahead, 'spx'],
      [ahead, 'ndx'],
      [addDays(ahead, 2), 'spx'],
    ]);
    expect(Date.parse(calls[2]!.enteredAt)).toBeGreaterThan(Date.parse('2026-01-01T00:00:00Z'));
  });
});

describe('index outlook: frozen snapshots and outcomes (N794)', () => {
  let conn: string;
  let seq = 0;
  // A session long past, so the arrival time below is far too late to count.
  const late = '2026-12-16';

  const snapshot = (
    day: string,
    kind: 'close' | 'preopen',
    spxUp: number,
  ): OutlookSnapshotPush => ({
    day,
    snapshot: kind,
    frozenAt: '2026-12-15T21:30:05.000Z',
    version: 'baselines-2026-11',
    codeVersion: 'index-outlook 1',
    indexes: [
      {
        index: 'spx',
        predictions: [
          { label: 'cc', source: 'base', pUp: 0.54 },
          { label: 'cc', source: 'vix', pUp: spxUp },
          { label: 'co', source: 'base', pUp: 0.55 },
        ],
        setups: [{ key: 'washout', name: 'Washout bounce' }],
        vix: 19.3,
        impliedMove: null,
        coverage: null,
        rebuiltClose: false,
      },
    ],
  });

  async function push(kind: CompanionPushKind, payload: unknown) {
    seq += 1;
    const checked = PUSH_SCHEMAS[kind].safeParse(payload);
    await asUser(admin, (tx) =>
      queueCompanionPush(
        tx,
        { connectionId: conn, userId: admin },
        { kind, clientKey: `${kind}:${seq}`, payload: checked.success ? checked.data : payload },
      ),
    );
    const [out] = await applyCompanionPushes({
      core: t.worker.db,
      research: t.research!.worker.db,
    });
    return out!;
  }

  beforeAll(async () => {
    conn = (await asUser(admin, (tx) => pairCompanion(tx, admin))).connection.id;
    await asUser(admin, (tx) =>
      companionHello(
        tx,
        { connectionId: conn, userId: admin },
        { version: '0.4.0', platform: 'darwin-arm64' },
      ),
    );
  });

  it('stores a snapshot with the server’s arrival time; the first one stands', async () => {
    const before = Date.now();
    const out = await push('index_outlook_snapshot', snapshot(ahead, 'close', 0.57));
    expect(out.error).toBeUndefined();
    expect(out.result).toMatchObject({ day: ahead, snapshot: 'close', counts: true });
    const again = await push('index_outlook_snapshot', snapshot(ahead, 'close', 0.9));
    expect(again.error).toMatch(/already frozen/);
    const [stored] = await asUser(member, (tx) => outlookSnapshotsOn(tx, ahead));
    expect(stored!.indexes[0]!.predictions[1]).toEqual({ label: 'cc', source: 'vix', pUp: 0.57 });
    // The sender's own clock is kept as information; the server's decides.
    expect(stored!.frozenAt).toBe('2026-12-15T21:30:05.000Z');
    expect(Date.parse(stored!.receivedAt)).toBeGreaterThanOrEqual(before - 5_000);
    // The evening's numbers are kept for the record; the card shows none of them (N811).
    expect(outlookShownNumbers([stored!], 'spx')).toEqual([]);
    // Nothing changes or removes one, even as the owner role.
    await expect(
      t.owner.db.execute(sql`update index_outlook_snapshot set version = 'x'`),
    ).rejects.toThrow();
    await expect(t.owner.db.execute(sql`delete from index_outlook_snapshot`)).rejects.toThrow();
    // A malformed one is refused.
    const bad = await push('index_outlook_snapshot', { ...snapshot(ahead, 'preopen', 2), day: 1 });
    expect(bad.error).toBe('The push is malformed');
  });

  it('alerts once when the 9:10 run read the companion’s own bars, and once when it is back (N894)', async () => {
    const reason = 'The market store’s night update for 2026-11-02 is not finished';
    const run = async (day: string, bars?: OutlookSnapshotPush['bars']) => {
      const out = await push('index_outlook_snapshot', {
        ...snapshot(day, 'preopen', 0.5),
        ...(bars ? { bars } : {}),
      });
      expect(out.error).toBeUndefined();
      const rows = await t.owner.db.execute<{ title: string; body: string }>(
        sql`select title, body from notification where user_id = ${admin} order by created_at, id`,
      );
      return rows.map((r) => `${r.title} ${r.body}`);
    };
    const before = (await run('2026-11-02')).length;
    expect(await run('2026-11-03', { source: 'market_store' })).toHaveLength(before);
    const told = await run('2026-11-04', { source: 'lab', reason });
    expect(told).toHaveLength(before + 1);
    expect(told.at(-1)).toContain(reason);
    expect(await run('2026-11-05', { source: 'lab', reason })).toHaveLength(before + 1);
    const back = await run('2026-11-06', { source: 'market_store' });
    expect(back).toHaveLength(before + 2);
    expect(back.at(-1)).toContain('reads the market store again');
    // The alert never holds the numbers back.
    expect(await asUser(member, (tx) => outlookSnapshotsOn(tx, '2026-11-04'))).toHaveLength(1);
  });

  it('stores the pre-close overnight number beside the evening one (N811)', async () => {
    expect(await asUser(member, (tx) => outlookReleasedOnceFrom(tx))).toBeNull();
    const preclose = (day: string): OutlookSnapshotPush => ({
      ...snapshot(day, 'close', 0.5),
      snapshot: 'preclose',
      version: 'preclose-1-0123456789ab',
      codeVersion: 'index-outlook-preclose 1',
      indexes: [
        {
          index: 'spx',
          predictions: [{ label: 'co', source: 'base', pUp: 0.56 }],
          headline: [{ label: 'co', source: 'base' }],
          setups: [],
          vix: null,
          impliedMove: null,
          coverage: null,
          rebuiltClose: false,
        },
      ],
    });
    const out = await push('index_outlook_snapshot', preclose(ahead));
    expect(out.error).toBeUndefined();
    expect(out.result).toMatchObject({ day: ahead, snapshot: 'preclose', counts: true });
    const again = await push('index_outlook_snapshot', preclose(ahead));
    expect(again.error).toMatch(/already frozen/);
    const held = await asUser(member, (tx) => outlookSnapshotsOn(tx, ahead));
    expect(held.map((s) => s.snapshot)).toEqual(['close', 'preclose']);
    expect(outlookShownNumbers(held, 'spx')).toMatchObject([
      { label: 'co', snapshot: 'preclose', source: 'base', pUp: 0.56, counts: true, late: false },
    ]);
    expect(await asUser(member, (tx) => outlookReleasedOnceFrom(tx))).toBe(ahead);
    // Any other kind is still refused by the table itself.
    await expect(
      t.owner.db.execute(
        sql`insert into index_outlook_snapshot
              (day, snapshot, received_at, frozen_at, version, code_version, indexes)
            values (${ahead}::date, 'noon', now(), now(), 'x', 'x', '[]'::jsonb)`,
      ),
    ).rejects.toThrow();
  });

  it('keeps a snapshot that arrives after the open, marked as not counting', async () => {
    const out = await push('index_outlook_snapshot', snapshot(late, 'preopen', 0.61));
    expect(out.result).toMatchObject({ day: late, snapshot: 'preopen', counts: false });
    const [stored] = await asUser(member, (tx) => outlookSnapshotsOn(tx, late));
    expect(outlookShownNumbers([stored!], 'spx')[0]).toMatchObject({ label: 'cc', counts: false });
  });

  it('stores an outcome once; the official close replaces a rebuilt one, once', async () => {
    const outcome = (
      cc: number,
      rebuiltClose: boolean,
      leftOut?: { members: number; weight: number },
    ): OutlookOutcomePush => ({
      day: late,
      outcomes: [
        { index: 'spx', cc, co: 0.001, oc: 0.003, rebuiltClose, ...(leftOut ? { leftOut } : {}) },
      ],
      codeVersion: 'index-outlook 1',
    });
    // A late first pass with a light member left out (owner, 2026-12-21) is shown provisional.
    expect(
      (await push('index_outlook_outcome', outcome(0.004, true, { members: 1, weight: 0.0003 })))
        .result,
    ).toEqual({
      day: late,
      stored: ['spx'],
      kept: [],
    });
    const [provisional] = await asUser(member, (tx) => outlookResultHistory(tx, ahead));
    expect(provisional!.outcomes[0]).toMatchObject({ leftOut: { members: 1, weight: 0.0003 } });
    expect((await push('index_outlook_outcome', outcome(0.0042, false))).result).toMatchObject({
      stored: ['spx'],
    });
    expect((await push('index_outlook_outcome', outcome(-0.02, false))).result).toMatchObject({
      stored: [],
      kept: ['spx'],
    });
    await expect(
      t.owner.db.execute(sql`update index_outlook_outcome set cc = 1`),
    ).rejects.toThrow();
    const [result] = await asUser(member, (tx) => outlookResultHistory(tx, ahead));
    expect(result!.day).toBe(late);
    expect(result!.outcomes).toEqual([
      { day: late, index: 'spx', cc: 0.0042, co: 0.001, oc: 0.003, rebuiltClose: false },
    ]);
    // The late pre-open snapshot is not scored; there is no call for that session.
    expect(outlookResultLines(result!.outcomes[0]!, result!.snapshots, result!.calls)).toEqual([]);
    // The ML host reads back what arrived and when.
    const answer = await outlookCallsSince(t.worker.db, late);
    expect(answer.snapshots.map((s) => [s.day, s.snapshot])).toEqual([
      [late, 'preopen'],
      [ahead, 'close'],
      [ahead, 'preclose'],
    ]);
    expect(answer.outcomes).toEqual([{ day: late, index: 'spx', rebuiltClose: false }]);
  });

  it('lists finished sessions newest first, each with only its own numbers', async () => {
    const older = addDays(late, -1);
    const outcomes: OutlookOutcomePush['outcomes'] = [
      { index: 'spx', cc: -0.002, co: 0.001, oc: -0.003, rebuiltClose: false },
      { index: 'ndx', cc: 0.001, co: null, oc: null, rebuiltClose: true },
    ];
    await push('index_outlook_outcome', { day: older, outcomes, codeVersion: 'index-outlook 1' });
    const history = await asUser(member, (tx) => outlookResultHistory(tx, ahead));
    expect(history.map((h) => [h.day, h.outcomes.map((o) => o.index)])).toEqual([
      [late, ['spx']],
      [older, ['spx', 'ndx']],
    ]);
    expect(history[0]!.snapshots.map((s) => [s.day, s.snapshot])).toEqual([[late, 'preopen']]);
    expect(history[1]!.snapshots).toEqual([]);
    // The cap counts sessions, not rows, and the shown session itself is never included.
    expect((await asUser(member, (tx) => outlookResultHistory(tx, ahead, 1))).length).toBe(1);
    expect(
      (await asUser(member, (tx) => outlookResultHistory(tx, late))).map((h) => h.day),
    ).toEqual([older]);
  });

  it('keeps a session on the card until its result is in, if anything was frozen for it', async () => {
    const session = nextTradingDay(addDays(ahead, 20));
    const next = nextTradingDay(session);
    expect(await asUser(member, (tx) => outlookAwaitingResult(tx, next))).toBeNull();
    await push('index_outlook_snapshot', snapshot(session, 'preopen', 0.52));
    const awaiting = await asUser(member, (tx) => outlookAwaitingResult(tx, next));
    expect([awaiting?.day, awaiting?.snapshots.map((s) => s.snapshot)]).toEqual([
      session,
      ['preopen'],
    ]);
    const outcomes: OutlookOutcomePush['outcomes'] = [
      { index: 'spx', cc: 0.002, co: 0.001, oc: 0.001, rebuiltClose: true },
    ];
    await push('index_outlook_outcome', { day: session, outcomes, codeVersion: 'index-outlook 1' });
    expect(await asUser(member, (tx) => outlookAwaitingResult(tx, next))).toBeNull();
  });
});
