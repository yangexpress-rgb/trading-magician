import { sql } from 'drizzle-orm';
import type { LabStatusPush } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Transaction } from '../src/client';
import { companionHello, pairCompanion } from '../src/companion';
import { CLOUD_ONLY_TABLES, RESEARCH_EXPORT_TABLES } from '../src/companion-fetch';
import { applyCompanionPushes, PUSH_SCHEMAS, queueCompanionPush } from '../src/companion-push';
import {
  chooseLabHost,
  labHostCandidates,
  latestLabStatus,
  latestMlSummary,
  ruleStrategiesLive,
} from '../src/lab';
import { users } from '../src/schema';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * Pattern Lab P0 (requirements v0.1, N740, ADR 0205): the host's status push
 * lands as an artifact in the Research Store, the first host claims
 * `lab_host`, another computer is refused until an admin moves the host (A3,
 * §9 M1), and artifacts are never rewritten nor sent back to the Mac.
 */

let t: TestDatabase;
let admin: string;
let macbook: string;
let studio: string;
let seq = 0;

const asUser = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);
const apply = () => applyCompanionPushes({ core: t.worker.db, research: t.research!.worker.db });

const status = (madeAt: string, lastDay = '2026-12-16'): LabStatusPush => ({
  madeAt,
  host: { version: '0.4.0', platform: 'darwin-arm64', dataBytes: 123 },
  libraryVersion: 1,
  universe: {
    id: 'sp500',
    label: 'S&P 500',
    from: '2016-01-04',
    periods: 10,
    symbols: 10,
    resolved: 9,
    priced: 8,
    membersLastDay: 5,
    pricedLastDay: 5,
    unpriced: ['OLD1', 'OLD2'],
  },
  bars: {
    barSize: '1d',
    symbols: 8,
    rows: 1000,
    firstDay: '2016-01-04',
    lastDay,
    expectedLastDay: '2026-12-16',
    behind: 0,
    gaps: [],
    pending: 0,
  },
  features: {
    columns: 90,
    families: [{ id: 'rsi', label: 'RSI', kind: 'own', columns: 6, app: 6 }],
    rows: 1000,
    firstDay: '2016-01-04',
    lastDay,
    pending: 0,
    rankedTo: lastDay,
  },
  market: [{ symbol: 'SPY', lastDay }],
  checks: [{ id: 'truncation', label: 'No look-ahead', passed: true, detail: 'ok', checked: 3 }],
});

/** The push route's check (apps/web companion api.ts): a payload it refuses is queued as-is. */
function routeChecked(payload: unknown): unknown {
  const checked = PUSH_SCHEMAS.lab_status.safeParse(payload);
  return checked.success ? checked.data : payload;
}

async function push(conn: string, payload: unknown) {
  seq += 1;
  await asUser(admin, (tx) =>
    queueCompanionPush(
      tx,
      { connectionId: conn, userId: admin },
      // Through the same check the push route runs, so a field it drops is dropped here too.
      { kind: 'lab_status', clientKey: `lab_status:${seq}`, payload: routeChecked(payload) },
    ),
  );
  const [out] = await apply();
  return out!;
}

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  return row!.id;
}

async function pairAndHello(version: string, platform: string): Promise<string> {
  const conn = (await asUser(admin, (tx) => pairCompanion(tx, admin))).connection.id;
  await asUser(admin, (tx) =>
    companionHello(tx, { connectionId: conn, userId: admin }, { version, platform }),
  );
  return conn;
}

beforeAll(async () => {
  t = await createTestDatabase({ research: true });
  admin = await createUser('lab-admin@example.com');
  await t.owner.db.execute(sql`insert into platform_admin (user_id) values (${admin})`);
  macbook = await pairAndHello('0.4.0', 'darwin-arm64');
  studio = await pairAndHello('0.4.0', 'darwin-arm64-studio');
});

afterAll(async () => {
  await t?.drop();
});

describe('Pattern Lab artifacts (N740)', () => {
  it('stores the first status and lets that computer claim the host', async () => {
    expect(await latestLabStatus(t.research!.app.db)).toBeUndefined();
    const out = await push(macbook, status('2026-12-17T01:00:00.000Z'));
    expect(out.error).toBeUndefined();
    expect(out.result).toMatchObject({ claimedHost: true });
    const latest = await latestLabStatus(t.research!.app.db);
    expect(latest?.status.universe.priced).toBe(8);
    expect(latest?.source).toContain('0.4.0');
    const hosts = await labHostCandidates(t.app.db, admin);
    expect(hosts.find((h) => h.connectionId === macbook)?.chosen).toBe(true);
    expect(hosts.find((h) => h.connectionId === studio)?.chosen).toBe(false);
  });

  it('refuses another computer until an admin moves the host (A3, M1)', async () => {
    const refused = await push(studio, status('2026-12-17T02:00:00.000Z'));
    expect(refused.error).toMatch(/Another computer is the ML host/);
    expect((await latestLabStatus(t.research!.app.db))?.madeAt).toBe('2026-12-17T01:00:00.000Z');

    // A member who is not an admin cannot move it.
    const member = await createUser('lab-member@example.com');
    await expect(
      chooseLabHost(t.app.db, { producerUserId: admin, connectionId: studio, byUserId: member }),
    ).rejects.toThrow();

    await chooseLabHost(t.app.db, { producerUserId: admin, connectionId: studio, byUserId: admin });
    const moved = await push(studio, status('2026-12-17T03:00:00.000Z', '2026-12-16'));
    expect(moved.error).toBeUndefined();
    expect(moved.result).toMatchObject({ claimedHost: false });
    expect((await latestLabStatus(t.research!.app.db))?.madeAt).toBe('2026-12-17T03:00:00.000Z');
    const old = await push(macbook, status('2026-12-17T04:00:00.000Z'));
    expect(old.error).toMatch(/Another computer is the ML host/);
  });

  it('refuses a malformed status', async () => {
    const out = await push(studio, { madeAt: 'yesterday' });
    expect(out.error).toBe('The push is malformed');
  });

  it('N791: keeps the daily summary apart from the status, once per session and content', async () => {
    const summary = (asOf: string, signals = 0) => ({
      version: 1,
      asOf,
      regime: {
        days: [asOf],
        spyVsSma200: [-0.0199],
        spyRet20: [-0.0495],
        spyRet1: [0.0329],
        vix: [23.77],
        vixVsMa20: [0.9858],
        breadth200: [0.504],
      },
      rules: [{ rule: 'cap_strict', signals, members: 503, rows: [] }],
    });
    expect(await latestMlSummary(t.research!.app.db)).toBeUndefined();
    const first = await push(studio, {
      ...status('2026-12-17T05:00:00.000Z'),
      mlSummary: summary('2026-12-16'),
    });
    expect(first.result).toMatchObject({ mlSummary: 'stored' });
    // The summary is its own artifact; the status row doesn't carry a copy.
    const [row] = await t.research!.app.db.execute<{ has: boolean }>(
      sql`select payload ? 'mlSummary' as has from lab_artifact where kind = 'status'
           order by made_at desc limit 1`,
    );
    expect(row?.has).toBe(false);
    const again = await push(studio, {
      ...status('2026-12-17T05:05:00.000Z'),
      mlSummary: summary('2026-12-16'),
    });
    expect(again.result).toMatchObject({ mlSummary: 'unchanged' });
    await push(studio, {
      ...status('2026-12-17T05:10:00.000Z'),
      mlSummary: summary('2026-12-17', 2),
    });
    const latest = await latestMlSummary(t.research!.app.db);
    expect(latest?.summary.asOf).toBe('2026-12-17');
    expect(latest?.summary.rules[0]?.signals).toBe(2);
    // A broken summary is refused on its own: the status still lands.
    const broken = await push(studio, {
      ...status('2026-12-17T05:15:00.000Z'),
      mlSummary: { version: 9 },
    });
    expect(broken.error).toBeUndefined();
    expect(broken.result).toMatchObject({ mlSummary: 'refused' });
    expect((await latestLabStatus(t.research!.app.db))?.madeAt).toBe('2026-12-17T05:15:00.000Z');
    expect((await latestMlSummary(t.research!.app.db))?.summary.asOf).toBe('2026-12-17');
  });

  it('N791: finds no live strategy where the person has none of the rule strategies', async () => {
    const live = await asUser(admin, (tx) => ruleStrategiesLive(tx, ['S00429', 'S00402']));
    expect(live.size).toBe(0);
  });

  it('N762: a feature-store build with more than 5% fewer rows alerts the admin once', async () => {
    const ml = (last: number, before: number, through: string) => ({
      version: 'ml_v1',
      ok: true,
      ranAt: `${through}T22:00:00.000Z`,
      through,
      seconds: 80,
      error: null,
      rowsLastDay: last,
      rowsDayBefore: before,
      rowDropPct: Math.round(((before - last) / before) * 10_000) / 100,
      labelsThrough: '2026-12-03',
      carriedDays: [],
      rankFailures: [],
      nan: [{ column: 'mkt_vix', share: 0 }],
    });
    const notes = async () =>
      (
        await t.owner.db.execute<{ n: number }>(
          sql`select count(*)::int as n from notification where user_id = ${admin} and kind = 'lab_alert'`,
        )
      )[0]!.n;
    const fine = await push(studio, {
      ...status('2026-12-17T05:00:00.000Z'),
      mlStore: ml(599, 600, '2026-12-16'),
    });
    expect(fine.error).toBeUndefined();
    expect(await notes()).toBe(0);
    const drop = await push(studio, {
      ...status('2026-12-17T06:00:00.000Z'),
      mlStore: ml(540, 600, '2026-12-17'),
    });
    expect(drop.error).toBeUndefined();
    expect(drop.result).toMatchObject({ mlRowsRule: 'notification' });
    expect(await notes()).toBe(1);
    // The same build again (the six-hourly push) sends nothing new.
    await push(studio, {
      ...status('2026-12-17T07:00:00.000Z'),
      mlStore: ml(540, 600, '2026-12-17'),
    });
    expect(await notes()).toBe(1);
    // An older host without the field still parses.
    expect((await push(studio, status('2026-12-17T08:00:00.000Z'))).error).toBeUndefined();
  });

  it('never rewrites an artifact and keeps it out of the data move', async () => {
    await expect(
      t.research!.owner.db.execute(sql`update lab_artifact set source = 'x'`),
    ).rejects.toThrow();
    expect(CLOUD_ONLY_TABLES).toContain('lab_artifact');
    expect(RESEARCH_EXPORT_TABLES).not.toContain('lab_artifact');
  });
});
