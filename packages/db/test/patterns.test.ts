import type { PatternScanConfig } from '@tm/domain';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Transaction } from '../src/client';
import {
  factorStoreHasRows,
  fillPatternEventPaths,
  getPattern,
  getPatternScan,
  listPatternScans,
  patternEventPaths,
  patternsCoverage,
  patternsWithoutPaths,
  saveFactorCoverageReport,
  storedFactorCoverageReport,
  promotePattern,
  queuePatternScan,
  requestReverify,
  theoryNumberById,
} from '../src/patterns';
import { provisionWorkspace } from '../src/provision';
import {
  instruments,
  patternOccurrences,
  patterns,
  strategies,
  strategyLibraryEntries,
  users,
} from '../src/schema';
import { withTenant } from '../src/tenant';
import { createTestDatabase, type TestDatabase } from './harness';

/**
 * Pattern discovery's stored scans and patterns (pattern brief §6, §9, §10,
 * ADR 0091): scans are private to their owner, a pattern's evidence cannot be
 * rewritten, and promotion (fixture 6) creates exactly one theory with the
 * evidence text and the link back, and no strategy.
 */

let t: TestDatabase;
let userA: string;
let userB: string;
let scanId: string;
let patternId: string;

const as = <T>(userId: string, fn: (tx: Transaction) => Promise<T>) =>
  withTenant(t.app.db, { userId }, fn);

async function createUser(email: string): Promise<string> {
  const [row] = await t.auth.db
    .insert(users)
    .values({ name: email.split('@')[0] ?? email, email })
    .returning({ id: users.id });
  return row!.id;
}

const config: PatternScanConfig = {
  universe: { kind: 'group', id: 'sp500' },
  outcome: { direction: 'spike', pct: 8, horizon: 15 },
  categories: ['price', 'fundamentals'],
  maxDepth: 3,
  minSupport: 40,
  range: {},
  split: { discovery: 0.7 },
  memberIds: [],
  factors: [],
  catalogueVersion: 1,
};

const stats = {
  discovery: {
    n: 300,
    hits: 120,
    rate: 0.4,
    baseRate: 0.2,
    lift: 2,
    wilsonLower: 0.35,
    pValue: 1e-9,
  },
  holdout: {
    n: 55,
    hits: 41,
    rate: 41 / 55,
    baseRate: 0.21,
    lift: 3.5,
    wilsonLower: 0.62,
    pValue: 1e-12,
  },
  level: 2,
  failedChecks: [],
};

beforeAll(async () => {
  t = await createTestDatabase();
  userA = await createUser('pat-a@example.test');
  userB = await createUser('pat-b@example.test');
  await provisionWorkspace(t.app.db, { userId: userA, displayName: 'A' });
  await provisionWorkspace(t.app.db, { userId: userB, displayName: 'B' });
  scanId = await as(userA, (tx) => queuePatternScan(tx, userA, config, 'S&P 500: Spike +8% / 15d'));
  // The miner's writes (worker login): the scan's result and one verified pattern.
  await t.owner.db.execute(sql`
    update pattern_scan set status = 'done', candidates_tested = 1234, finalists = 1, verified = 1,
      effective = ${JSON.stringify({ from: '2016-01-04', discoveryEnd: '2022-12-30', holdoutStart: '2023-01-03', to: '2026-11-12' })}::jsonb,
      finished_at = now()
    where id = ${scanId}`);
  const [row] = await t.owner.db
    .insert(patterns)
    .values({
      scanId,
      userId: userA,
      rank: 1,
      rule: [
        { factor: 'return_21d', mode: 'cross', bucket: 'top' },
        { factor: 'volume_ratio_60', mode: 'own', bucket: 'high' },
      ],
      stats,
      status: 'verified',
    })
    .returning({ id: patterns.id });
  patternId = row!.id;
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('pattern scans', () => {
  it('are queued for the owner and invisible to others', async () => {
    const mine = await as(userA, (tx) => listPatternScans(tx));
    expect(mine.map((s) => s.id)).toEqual([scanId]);
    expect(await as(userB, (tx) => listPatternScans(tx))).toEqual([]);
    expect(await as(userB, (tx) => getPattern(tx, patternId))).toBeUndefined();
  });

  it("keep a pattern's evidence fixed", async () => {
    await expect(
      as(userA, (tx) =>
        tx.update(patterns).set({ status: 'candidate' }).where(eq(patterns.id, patternId)),
      ),
    ).rejects.toThrow();
    await as(userA, (tx) => requestReverify(tx, patternId));
    const p = await as(userA, (tx) => getPattern(tx, patternId));
    expect(p?.status).toBe('verified');
    expect(p?.decayStats?.reverifyRequestedAt).toBeTruthy();
  });
});

describe('promotion (fixture 6)', () => {
  it('creates exactly one theory with the evidence and the link, and no strategy', async () => {
    const before = await t.owner.db
      .select({ n: sql<number>`count(*)::int` })
      .from(strategyLibraryEntries);
    const strategiesBefore = await t.owner.db
      .select({ n: sql<number>`count(*)::int` })
      .from(strategies);
    const result = await as(userA, async (tx) => {
      const p = (await getPattern(tx, patternId))!;
      const s = (await getPatternScan(tx, scanId))!;
      return promotePattern(tx, userA, p, s);
    });
    expect(result.registrationNumber).toMatch(/^T/);
    const after = await t.owner.db
      .select({ n: sql<number>`count(*)::int` })
      .from(strategyLibraryEntries);
    const strategiesAfter = await t.owner.db
      .select({ n: sql<number>`count(*)::int` })
      .from(strategies);
    expect(after[0]!.n).toBe(before[0]!.n + 1);
    expect(strategiesAfter[0]!.n).toBe(strategiesBefore[0]!.n);

    const [entry] = await t.owner.db
      .select()
      .from(strategyLibraryEntries)
      .where(eq(strategyLibraryEntries.id, result.id));
    expect(entry!.name).toContain('Pattern: ');
    expect(entry!.longDescription).toContain('41 of 55 (74.55%)');
    expect(entry!.longDescription).toContain('1234 rules');
    expect(entry!.longDescription).toContain('survivorship');

    const p = await as(userA, (tx) => getPattern(tx, patternId));
    expect(p?.promotedTheoryId).toBe(result.id);
    expect(p?.promotedStatus).toBe('verified');
    expect(await as(userA, (tx) => theoryNumberById(tx, result.id))).toBe(
      result.registrationNumber,
    );
  });

  it('refuses a second promotion', async () => {
    await expect(
      as(userA, async (tx) => {
        const p = (await getPattern(tx, patternId))!;
        const s = (await getPatternScan(tx, scanId))!;
        return promotePattern(tx, userA, p, s);
      }),
    ).rejects.toThrow(/already in the Theory Library/);
  });
});

describe('event-study paths stored on each occurrence (N499)', () => {
  // Trading days for one instrument: weekdays from 2024-01-01, close_ret = day index / 1000.
  const days: string[] = [];
  for (let d = new Date('2024-01-01T00:00:00Z'); days.length < 80; d.setUTCDate(d.getUTCDate() + 1))
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) days.push(d.toISOString().slice(0, 10));
  let instrumentId: string;
  let otherId: string;

  beforeAll(async () => {
    const rows = await t.owner.db.select({ id: instruments.id }).from(instruments).limit(2);
    instrumentId = rows[0]!.id;
    otherId = rows[1]!.id;
    for (let i = 0; i < days.length; i += 1)
      await t.owner.db.execute(sql`
        insert into factor_snapshot (as_of, instrument_id, "values", close_ret, catalogue_version)
        values (${days[i]!}, ${instrumentId}, '{}'::jsonb, ${(i + 1) / 1000}, 1)`);
    // Two occurrences with factor rows, one on a day the store lacks for its instrument.
    await t.owner.db.insert(patternOccurrences).values([
      ...[30, 50].map((i) => ({
        patternId,
        userId: userA,
        instrumentId,
        asOf: days[i]!,
        window: i === 30 ? 'discovery' : 'holdout',
        hit: true,
        maxRunup: 0.1,
        maxDrawdown: -0.02,
        forwardReturn: 0.05,
      })),
      {
        patternId,
        userId: userA,
        instrumentId: otherId,
        asOf: days[40]!,
        window: 'holdout',
        hit: false,
        maxRunup: 0.01,
        maxDrawdown: -0.03,
        forwardReturn: -0.01,
      },
    ]);
  });

  it('reads the same event study before and after the paths are stored', async () => {
    const before = await as(userA, (tx) => patternEventPaths(tx, patternId, 'holdout', 10, 20));
    expect(await patternsWithoutPaths(t.worker.db, 10)).toEqual([{ patternId, horizon: 15 }]);
    expect(await factorStoreHasRows(t.worker.db)).toBe(true);
    // The worker's login fills them (horizon 15: offsets -9 to +20).
    expect(await fillPatternEventPaths(t.worker.db, patternId, 15)).toBe(3);
    expect(await fillPatternEventPaths(t.worker.db, patternId, 15)).toBe(0);
    expect(await patternsWithoutPaths(t.worker.db, 10)).toEqual([]);
    const stored = await t.owner.db
      .select({ asOf: patternOccurrences.asOf, path: patternOccurrences.path })
      .from(patternOccurrences)
      .where(eq(patternOccurrences.patternId, patternId));
    const byDay = new Map(stored.map((r) => [r.asOf, r.path]));
    const path = byDay.get(days[50]!)!;
    expect(path).toHaveLength(30);
    expect(path[0]).toBeCloseTo(42 / 1000, 6); // offset -9: day index 41
    expect(path[29]).toBeCloseTo(71 / 1000, 6); // offset +20: day index 70
    expect(byDay.get(days[40]!)).toEqual([]); // no factor rows for that instrument
    // The cloud's factor store is no longer read for them: emptying it changes nothing.
    await t.owner.db.execute(sql`truncate factor_snapshot`);
    const after = await as(userA, (tx) => patternEventPaths(tx, patternId, 'holdout', 10, 20));
    expect(after).toHaveLength(before.length);
    const asObj = (ps: typeof before) =>
      ps.map((p) => Object.fromEntries([...p.returns].map(([k, v]) => [k, Number(v.toFixed(6))])));
    expect(asObj(after)).toEqual(asObj(before));
  });
});

describe("the Patterns page's coverage report (N499)", () => {
  const report = {
    rows: 10,
    days: 2,
    first: '2024-01-02',
    last: '2024-01-03',
    instruments: 5,
    tableBytes: 8192,
    factors: [],
    categories: [],
  };

  it('shows the companion report in companion mode, and never an older one over a newer one', async () => {
    expect(await storedFactorCoverageReport(t.worker.db)).toBeNull();
    // Before the first report, the store's own.
    const cloud = await as(userA, (tx) => patternsCoverage(tx, 'companion'));
    expect(cloud.source).toBeUndefined();
    const newer = new Date('2026-12-02T04:00:00Z');
    await saveFactorCoverageReport(t.worker.db, {
      report,
      madeAt: newer,
      source: 'Local companion 0.2.0 (darwin-arm64)',
    });
    await saveFactorCoverageReport(t.worker.db, {
      report: { ...report, rows: 1 },
      madeAt: new Date('2026-12-02T03:00:00Z'),
      source: 'Local companion 0.2.0 (darwin-arm64)',
    });
    const shown = await as(userA, (tx) => patternsCoverage(tx, 'companion'));
    expect(shown.report.rows).toBe(10);
    expect(shown.madeAt?.toISOString()).toBe(newer.toISOString());
    expect(shown.source).toBe('Local companion 0.2.0 (darwin-arm64)');
    // With research in the cloud, the store's own report.
    expect((await as(userA, (tx) => patternsCoverage(tx, 'cloud'))).source).toBeUndefined();
  });
});
