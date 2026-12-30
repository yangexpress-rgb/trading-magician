import { STUDIO_TIMING_DEFAULTS } from '@tm/domain';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Transaction } from '../src/client';
import { users } from '../src/schema';
import { readStudioTimingRow, setStudioTiming, StudioTimingRefused } from '../src/studio-timing';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

/** N949: the owner's job times for the Studio, saved on Patterns › Setup. */

let t: TestDatabase;
let admin: string;
let member: string;

const as = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  return row!.id;
}

beforeAll(async () => {
  t = await createTestDatabase();
  admin = await createUser('timing-admin@example.test');
  member = await createUser('timing-member@example.test');
  await t.owner.db.execute(sql`insert into platform_admin (user_id) values (${admin})`);
}, 120_000);

afterAll(async () => {
  await t?.drop();
});

describe('the Studio’s job times (N949)', () => {
  it('reads the defaults until the owner saves, then the saved times', async () => {
    expect(await as(member, (tx) => readStudioTimingRow(tx))).toEqual({
      timing: STUDIO_TIMING_DEFAULTS,
      changedAt: null,
    });
    const late = {
      eveningAt: '02:00',
      nightAt: '03:00',
      intradayUntil: '07:00',
      discoverySlots: 2,
    };
    await as(admin, (tx) => setStudioTiming(tx, admin, late));
    const row = await as(member, (tx) => readStudioTimingRow(tx));
    expect(row.timing).toEqual(late);
    expect(row.changedAt).not.toBeNull();
    const changes = await t.ownerSql<{ what: string }[]>`
      select what from setup_change where what like 'timing.%' order by what`;
    expect(changes.map((c) => c.what)).toEqual([
      'timing.discovery_slots',
      'timing.evening',
      'timing.intraday_until',
      'timing.night',
    ]);
  });

  it('refuses times outside the limits, and anyone but a platform admin', async () => {
    await expect(
      as(admin, (tx) =>
        setStudioTiming(tx, admin, { ...STUDIO_TIMING_DEFAULTS, nightAt: '05:00' }),
      ),
    ).rejects.toBeInstanceOf(StudioTimingRefused);
    await expect(
      as(member, (tx) => setStudioTiming(tx, member, STUDIO_TIMING_DEFAULTS)),
    ).rejects.toThrow();
    await expect(
      t.appSql`insert into studio_timing (id, timing) values (1, '{}'::jsonb)`,
    ).rejects.toThrow(/permission denied/);
  });
});
