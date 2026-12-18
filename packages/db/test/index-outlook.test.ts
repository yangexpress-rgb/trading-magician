import { addDays, nyDate } from '@tm/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Transaction } from '../src/client';
import {
  OutlookCallRefused,
  outlookCallsOn,
  outlookCallsSince,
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

// A date well ahead of the test's clock, and one whose open has passed.
const ahead = addDays(nyDate(new Date()), 3);
const passed = addDays(nyDate(new Date()), -1);

beforeAll(async () => {
  t = await createTestDatabase();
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
      },
      expect.objectContaining({ index: 'ndx', direction: 'down', confidence: 55, reason: null }),
    ]);
  });

  it('refuses a second call, a late call and anyone but an admin', async () => {
    const call = { index: 'spx', direction: 'down', confidence: 80 } as const;
    await expect(
      asUser(admin, (tx) => recordOutlookCall(tx, { day: ahead, ...call })),
    ).rejects.toThrow(OutlookCallRefused);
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
