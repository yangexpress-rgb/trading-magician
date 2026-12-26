import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alpacaKeySubject, checkAlpacaKeys } from '../src/alpaca-key-watch';
import { users } from '../src/schema';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * The refused-key alert (N826): a key Alpaca refuses on most requests in a minute opens one
 * incident with one notification for the platform admin; when the key is accepted again or
 * no longer used, it closes with one notice.
 */

let t: TestDatabase;

const notes = async () =>
  [
    ...(await t.owner.db.execute<{ title: string; body: string }>(
      sql`select title, body from notification where kind = 'disconnect' order by created_at`,
    )),
  ] as { title: string; body: string }[];

const openIncidents = async () =>
  [
    ...(await t.owner.db.execute<{ subject_id: string; summary: string }>(
      sql`select subject_id::text, summary from execution_incident where resolved_at is null and rule_id is not null`,
    )),
  ] as { subject_id: string; summary: string }[];

beforeAll(async () => {
  t = await createTestDatabase();
  const [a] = await t.auth.db
    .insert(users)
    .values({ name: 'Admin', email: 'key-watch-admin@example.com' })
    .returning({ id: users.id });
  await t.owner.db.execute(sql`insert into platform_admin (user_id) values (${a!.id}::uuid)`);
});

afterAll(async () => {
  await t?.drop();
});

const routes = [{ route: '/v2/stocks/bars', n: 15 }];

describe('the refused-key alert (N826)', () => {
  it('tells the admin once while a key is refused, and once when it is no longer used', async () => {
    const at = (m: number) => new Date(Date.UTC(2026, 11, 24, 14, 30 + m));
    const ok = { key: '2VQN', requests: 80, refused: 0, routes };
    await checkAlpacaKeys(t.worker.db, [ok], at(0));
    expect(await notes()).toHaveLength(0);

    const bad = { key: 'HNEG', requests: 15, refused: 15, routes };
    for (const m of [1, 2, 3])
      await checkAlpacaKeys(t.worker.db, [ok, bad], at(m), { appKey: 'HNEG' });
    const told = await notes();
    expect(told).toHaveLength(1);
    expect(told[0]!.body).toContain('Alpaca refused 15 of 15 requests');
    const open = await openIncidents();
    expect(open.map((o) => o.subject_id)).toEqual([alpacaKeySubject('HNEG')]);
    expect(open[0]!.summary).toContain('••••HNEG (the app key)');

    // The key is replaced in the app: no more requests with it.
    await checkAlpacaKeys(
      t.worker.db,
      [ok, { key: 'HNEG', requests: 0, refused: 0, routes: [] }],
      at(4),
    );
    expect(await openIncidents()).toHaveLength(0);
    expect((await notes()).map((n) => n.title).at(-1)).toBe(
      'Alpaca accepts the key again, or it is no longer used',
    );
  });
});
