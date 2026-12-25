import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Transaction } from '../src/client';
import { companionHello, pairCompanion, renameCompanion } from '../src/companion';
import { chooseLabHost } from '../src/lab';
import { checkLabHost } from '../src/lab-host-watch';
import { users } from '../src/schema';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * The silent-host alert (N810): judged only from 30 minutes before a trading day's
 * scheduled runs, one notification when the ML host has been silent for more than
 * 15 minutes, one when it is back, to the admin alone.
 */

let t: TestDatabase;
let admin: string;
let host: string;

const asUser = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);

const lastContact = async (iso: string) => {
  await t.owner.db.execute(
    sql`update agent_connection set last_used_at = ${iso}::timestamptz where id = ${host}::uuid`,
  );
  await t.owner.db.execute(
    sql`update research_companion set seen_at = ${iso}::timestamptz where connection_id = ${host}::uuid`,
  );
};

const check = (iso: string) => checkLabHost(t.worker.db, new Date(iso));

const notes = async () =>
  [
    ...(await t.owner.db.execute<{ user_id: string; title: string; body: string }>(
      sql`select user_id::text, title, body from notification where kind = 'lab_alert' order by created_at`,
    )),
  ] as { user_id: string; title: string; body: string }[];

beforeAll(async () => {
  t = await createTestDatabase();
  const [a] = await t.auth.db
    .insert(users)
    .values({ name: 'Admin', email: 'host-watch-admin@example.com' })
    .returning({ id: users.id });
  admin = a!.id;
  await t.owner.db.execute(sql`insert into platform_admin (user_id) values (${admin}::uuid)`);
  host = (await asUser(admin, (tx) => pairCompanion(tx, admin))).connection.id;
  await asUser(admin, (tx) => renameCompanion(tx, admin, host, 'Mac Studio'));
  await asUser(admin, (tx) =>
    companionHello(
      tx,
      { connectionId: host, userId: admin },
      { version: '0.4.0', platform: 'darwin-arm64' },
    ),
  );
  await chooseLabHost(t.app.db, { producerUserId: admin, connectionId: host, byUserId: admin });
});

afterAll(async () => {
  await t?.drop();
});

beforeEach(async () => {
  await t.owner.db.execute(sql`delete from notification`);
});

describe('the silent-host alert (N810)', () => {
  it('says nothing outside the watched windows, however long the silence', async () => {
    await lastContact('2026-12-22T20:00:00Z');
    // 8:39 AM, a session's midday, Christmas morning and a Saturday.
    for (const at of [
      '2026-12-23T13:39:00Z',
      '2026-12-23T17:00:00Z',
      '2026-12-25T14:00:00Z',
      '2026-12-26T14:00:00Z',
    ])
      expect(await check(at)).toBeUndefined();
    expect(await notes()).toEqual([]);
  });

  it('says nothing while the host is in touch, up to 15 minutes', async () => {
    await lastContact('2026-12-23T13:45:00Z');
    expect(await check('2026-12-23T13:50:00Z')).toMatchObject({ band: 'none' });
    expect(await check('2026-12-23T14:00:00Z')).toMatchObject({ silentMin: 15, band: 'none' });
    expect(await notes()).toEqual([]);
  });

  it('tells the admin once when it goes silent and once when it is back', async () => {
    await lastContact('2026-12-23T13:45:00Z');
    expect(await check('2026-12-23T14:00:30Z')).toMatchObject({ band: 'notification' });
    await check('2026-12-23T14:01:30Z');
    await check('2026-12-23T14:10:00Z');
    let sent = await notes();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      user_id: admin,
      title: 'Notification: ML host not checking in',
    });
    expect(sent[0]!.body).toContain('The ML host (Mac Studio)');
    expect(sent[0]!.body).toContain('Last contact Dec 23, 2026, 8:45 AM ET');
    expect(sent[0]!.body).toContain('pre-open outlook, Dec 23, 2026, 9:10 AM ET');

    // Still silent through the day and into the next window: nothing more is sent.
    expect(await check('2026-12-23T17:00:00Z')).toMatchObject({ band: 'notification' });
    await check('2026-12-23T21:05:00Z');
    expect(await notes()).toHaveLength(1);

    // Back between two runs: said at once, not at the next window.
    await lastContact('2026-12-23T22:00:00Z');
    expect(await check('2026-12-23T22:01:00Z')).toMatchObject({ band: 'none' });
    sent = await notes();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ title: 'The ML host is checking in again' });
    expect(sent[1]!.body).toContain(
      'Next scheduled run: pre-open outlook, Dec 24, 2026, 9:10 AM ET',
    );
    expect(await check('2026-12-23T22:02:00Z')).toBeUndefined();
  });

  it('reports the next outage on its own', async () => {
    // Silent through the evening, when no run is due: told before the next morning's run.
    expect(await check('2026-12-24T02:05:00Z')).toBeUndefined();
    expect(await check('2026-12-24T13:40:00Z')).toMatchObject({ band: 'notification' });
    expect((await notes()).map((n) => n.title)).toEqual(['Notification: ML host not checking in']);
  });
});
