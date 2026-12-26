import { sql } from 'drizzle-orm';
import { MARKET_STORE_COVERAGE_KEEP, type MarketStoreCoveragePush } from '@tm/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Transaction } from '../src/client';
import { companionHello, pairCompanion } from '../src/companion';
import {
  applyCompanionPushes,
  COMPANION_PUSH_KINDS,
  PUSH_SCHEMAS,
  queueCompanionPush,
} from '../src/companion-push';
import {
  applyMarketStoreCoverage,
  marketStoreCoverageCount,
  marketStoreCoverageView,
} from '../src/market-store';
import { users } from '../src/schema';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * The Studio store's coverage summaries (ADR 0223, spec rule L4, N816): pushed
 * through the producer's pairing, applied by the worker, kept as the latest
 * and a short history, read by admins only.
 */

let t: TestDatabase;
let admin: string;
let member: string;
let adminConn: string;
let memberConn: string;

const asUser = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);
const apply = () => applyCompanionPushes({ core: t.worker.db, research: t.research!.worker.db });

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  return row!.id;
}

const dataset = (
  id: string,
  over: Partial<MarketStoreCoveragePush['datasets'][number]> = {},
): MarketStoreCoveragePush['datasets'][number] => ({
  id,
  label: id === 'daily_bars' ? 'Daily bars (raw)' : 'Corporate actions',
  vendor: 'alpaca',
  feed: id === 'daily_bars' ? 'sip' : null,
  symbols: 1312,
  rows: 3_100_000,
  firstDay: '2016-01-04',
  lastDay: '2026-12-23',
  dataThrough: '2026-12-23',
  updatedAt: '2026-12-24T03:10:00Z',
  gapCount: 2,
  gapSample: [{ symbol: 'XYZ', from: '2019-03-04', to: '2019-03-05', days: 2 }],
  ...over,
});

const summary = (over: Partial<MarketStoreCoveragePush> = {}): MarketStoreCoveragePush => ({
  madeAt: '2026-12-24T03:15:00Z',
  storeVersion: 'store-2026-12-24.1',
  storeCommit: 'abc1234',
  dataThrough: '2026-12-23',
  datasets: [dataset('daily_bars'), dataset('corporate_actions')],
  ...over,
});

beforeAll(async () => {
  t = await createTestDatabase({ research: true });
  admin = await createUser('store-admin@example.com');
  member = await createUser('store-member@example.com');
  await t.owner.db.execute(sql`insert into platform_admin (user_id) values (${admin})`);
  adminConn = (await asUser(admin, (tx) => pairCompanion(tx, admin))).connection.id;
  memberConn = (await asUser(member, (tx) => pairCompanion(tx, member))).connection.id;
  await asUser(admin, (tx) =>
    companionHello(
      tx,
      { connectionId: adminConn, userId: admin },
      { version: '0.9.0', platform: 'darwin-arm64' },
    ),
  );
});

afterAll(async () => {
  await t?.drop();
});

describe('Market data store coverage (N816)', () => {
  it('stores every push kind the code knows', async () => {
    const [row] = await t.owner.db.execute<{ def: string }>(
      sql`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'companion_push_kind'`,
    );
    for (const kind of COMPANION_PUSH_KINDS) expect(row?.def).toContain(`'${kind}'`);
  });

  it('shows no store until one reports', async () => {
    expect(await asUser(admin, (tx) => marketStoreCoverageView(tx))).toBeNull();
  });

  it('applies the producer’s summary and shows it to admins only', async () => {
    const who = { connectionId: adminConn, userId: admin };
    const queued = await asUser(admin, (tx) =>
      queueCompanionPush(tx, who, {
        kind: 'market_store_coverage',
        clientKey: 'coverage:1',
        payload: summary(),
      }),
    );
    const [done] = await apply();
    expect(done).toMatchObject({
      id: queued.id,
      kind: 'market_store_coverage',
      result: { storeVersion: 'store-2026-12-24.1', datasets: 2, dataThrough: '2026-12-23' },
    });
    const view = await asUser(admin, (tx) => marketStoreCoverageView(tx));
    expect(view?.latest).toMatchObject({
      connectionId: adminConn,
      source: 'Local companion 0.9.0 (darwin-arm64)',
      storeVersion: 'store-2026-12-24.1',
      storeCommit: 'abc1234',
      dataThrough: '2026-12-23',
      madeAt: '2026-12-24T03:15:00.000Z',
    });
    expect(view?.datasets.map((d) => [d.id, d.fromOlder])).toEqual([
      ['daily_bars', false],
      ['corporate_actions', false],
    ]);
    expect(view?.companion).toMatchObject({ version: '0.9.0', platform: 'darwin-arm64' });
    expect(view?.companion.seenAt).not.toBeNull();
    // Members read nothing (row-level security), even with the table granted.
    expect(await asUser(member, (tx) => marketStoreCoverageView(tx))).toBeNull();
  });

  it('keeps a dataset the latest summary left out, marked as older', async () => {
    const who = { connectionId: adminConn, userId: admin };
    await asUser(admin, (tx) =>
      queueCompanionPush(tx, who, {
        kind: 'market_store_coverage',
        clientKey: 'coverage:2',
        payload: summary({
          madeAt: '2026-12-25T03:15:00Z',
          storeVersion: 'store-2026-12-25.1',
          datasets: [dataset('daily_bars', { lastDay: '2026-12-24', gapCount: 0, gapSample: [] })],
        }),
      }),
    );
    await apply();
    const view = await asUser(admin, (tx) => marketStoreCoverageView(tx));
    expect(view?.latest.storeVersion).toBe('store-2026-12-25.1');
    expect(view?.datasets.map((d) => [d.id, d.lastDay, d.fromOlder])).toEqual([
      ['daily_bars', '2026-12-24', false],
      ['corporate_actions', '2026-12-23', true],
    ]);
    expect(view?.history.map((h) => h.storeVersion)).toEqual(['store-2026-12-24.1']);
  });

  it('keeps the known events and the longer gap list (N835)', async () => {
    const known = [
      {
        symbol: 'CR',
        day: '2023-04-04',
        event: 'spin-off',
        reason: 'no usable close for the spun-off company (CXT)',
        affectsBars: true,
      },
    ];
    await asUser(admin, (tx) =>
      queueCompanionPush(
        tx,
        { connectionId: adminConn, userId: admin },
        {
          kind: 'market_store_coverage',
          clientKey: 'coverage:known',
          payload: summary({
            datasets: [
              dataset('daily_bars', {
                gapCount: 45,
                gapSample: Array.from({ length: 45 }, (_, i) => ({
                  symbol: `S${i}`,
                  from: '2019-03-04',
                  to: '2019-03-04',
                })),
              }),
              dataset('adjustment_factors', { knownCount: 1, known }),
            ],
          }),
        },
      ),
    );
    const [done] = await apply();
    expect(done?.error).toBeUndefined();
    const view = await asUser(admin, (tx) => marketStoreCoverageView(tx));
    expect(view?.datasets.find((d) => d.id === 'daily_bars')?.gapSample).toHaveLength(45);
    expect(view?.datasets.find((d) => d.id === 'adjustment_factors')).toMatchObject({
      knownCount: 1,
      known,
    });
  });

  it('refuses a member’s summary and a malformed one', async () => {
    await asUser(member, (tx) =>
      queueCompanionPush(
        tx,
        { connectionId: memberConn, userId: member },
        { kind: 'market_store_coverage', clientKey: 'coverage:m', payload: summary() },
      ),
    );
    await asUser(admin, (tx) =>
      queueCompanionPush(
        tx,
        { connectionId: adminConn, userId: admin },
        {
          kind: 'market_store_coverage',
          clientKey: 'coverage:bad',
          payload: { ...summary(), datasets: [{ id: 'Daily Bars!' }] },
        },
      ),
    );
    const done = await apply();
    expect(done.map((d) => d.error)).toEqual([
      'Only the research producer’s companion may publish shared research',
      'The push is malformed',
    ]);
    expect(PUSH_SCHEMAS.market_store_coverage.safeParse(summary()).success).toBe(true);
  });

  it('keeps a short history per pairing', async () => {
    // After the reports the tests above sent: a fixed day would one day lie before them.
    const start = Date.now();
    await t.worker.db.transaction(async (tx) => {
      for (let i = 0; i < MARKET_STORE_COVERAGE_KEEP + 3; i += 1) {
        await applyMarketStoreCoverage(tx, {
          connectionId: adminConn,
          source: 'Local companion',
          payload: summary({ storeVersion: `bulk-${i}` }),
          receivedAt: new Date(start + i * 1000),
        });
      }
    });
    expect(await t.worker.db.transaction((tx) => marketStoreCoverageCount(tx))).toBe(
      MARKET_STORE_COVERAGE_KEEP,
    );
    const view = await asUser(admin, (tx) => marketStoreCoverageView(tx));
    expect(view?.latest.storeVersion).toBe(`bulk-${MARKET_STORE_COVERAGE_KEEP + 2}`);
    expect(view?.history).toHaveLength(14);
  });

  it('alerts the admin once while a price differs, and says when all match again (N849)', async () => {
    const count = { stocks: 200, bars: 5_560, reproduced: 5_560, adjustedBars: 40 };
    const good = {
      checkedAt: '2026-12-29T03:15:00Z',
      daily: count,
      fiveMinute: { ...count, stocks: 20, reproduced: 5_557 },
      differing: 0,
      differences: [],
      failed: null,
    };
    const bad = {
      ...good,
      differing: 3,
      differences: [
        {
          symbol: 'SNDK',
          series: '5m' as const,
          adjustment: 'split' as const,
          bars: 3,
          first: '2026-11-19T14:30:00Z',
        },
      ],
    };
    let n = 0;
    const night = async (prices: MarketStoreCoveragePush['prices']) => {
      n += 1;
      await asUser(admin, (tx) =>
        queueCompanionPush(
          tx,
          { connectionId: adminConn, userId: admin },
          { kind: 'market_store_coverage', clientKey: `prices:${n}`, payload: summary({ prices }) },
        ),
      );
      const [done] = await apply();
      expect(done?.error).toBeUndefined();
      const rows = await t.owner.db.execute<{ title: string; body: string }>(
        sql`select title, body from notification where user_id = ${admin} order by created_at, id`,
      );
      return rows.map((r) => `${r.title} ${r.body}`);
    };
    expect(await night(good)).toEqual([]);
    const opened = await night(bad);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toContain('3 bars');
    expect(opened[0]).toContain('SNDK');
    expect(await night(bad)).toHaveLength(1);
    // The night after, Alpaca could not be asked: the difference still counts.
    expect(await night({ ...bad, fiveMinute: null, failed: 'Alpaca went away' })).toHaveLength(1);
    expect(await night(good)).toHaveLength(2);
    // A check that failed and knows of no difference opens nothing.
    expect(await night({ ...good, fiveMinute: null, failed: 'Alpaca went away' })).toHaveLength(2);
    // An index member with another company's bars alerts though every price matches (N878).
    const stay = { symbol: 'DD', from: '2016-01-04', to: '2017-08-31', days: 420 };
    const members = { stays: 987, differing: [], known: [{ ...stay, why: 'known' }], failed: null };
    expect(await night({ ...good, members })).toHaveLength(2);
    const wrong = await night({ ...good, members: { ...members, differing: [stay], known: [] } });
    expect(wrong).toHaveLength(3);
    expect(wrong[2]).toContain('DD (another company’s bars, or none, while an index member)');
    expect(await night({ ...good, members })).toHaveLength(4);
  });

  it('keeps only the newest report of a running download (N850)', async () => {
    const from = Date.now() + 2 * 86_400_000;
    const activity = {
      what: '1-minute bars from 2020-01-02 to 2026-12-24',
      startedAt: '2026-12-31T18:00:00Z',
      done: 0,
      total: 100,
    };
    const count = { stocks: 200, bars: 5_560, reproduced: 5_560, adjustedBars: 40 };
    const prices = {
      checkedAt: '2026-12-31T03:15:00Z',
      daily: count,
      fiveMinute: null,
      differing: 0,
      differences: [],
      failed: 'Alpaca went away',
    };
    const report = (done: number, minute: number) =>
      t.worker.db.transaction((tx) =>
        applyMarketStoreCoverage(tx, {
          connectionId: adminConn,
          source: 'Local companion',
          payload: summary({ activity: { ...activity, done }, prices, storeVersion: `at-${done}` }),
          receivedAt: new Date(from + minute * 60_000),
        }),
      );
    await report(0, 0);
    await report(40, 15);
    await report(80, 30);
    const view = await asUser(admin, (tx) => marketStoreCoverageView(tx));
    expect(view?.latest.activity).toMatchObject({ what: activity.what, done: 80, total: 100 });
    expect(view?.latest.prices).toMatchObject({ failed: 'Alpaca went away', differing: 0 });
    expect(view?.history.filter((h) => h.storeVersion.startsWith('at-'))).toEqual([]);
  });
});
