import { sql } from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fillEventPathsPass } from '../src/patterns/event-paths';

/**
 * The worker stores each pattern occurrence's event-study path (N499, ADR 0143)
 * from the factor store, a time budget at a time, and says so plainly when the
 * store is gone.
 */

let t: TestDatabase;
let patternId: string;

beforeAll(async () => {
  t = await createTestDatabase();
  const [user] = await t.owner.db.execute<{ id: string }>(
    sql`insert into "user" (name, email) values ('paths', 'paths@example.test') returning id::text`,
  );
  const [inst] = await t.owner.db.execute<{ id: string }>(
    sql`select id::text from instrument order by symbol limit 1`,
  );
  const [scan] = await t.owner.db.execute<{ id: string }>(sql`
    insert into pattern_scan (user_id, config, summary, status)
    values (${user!.id}, '{"outcome":{"horizon":5}}'::jsonb, 'paths', 'done') returning id::text`);
  const [pattern] = await t.owner.db.execute<{ id: string }>(sql`
    insert into pattern (scan_id, user_id, rank, rule, stats, status)
    values (${scan!.id}, ${user!.id}, 1, '[]'::jsonb, '{}'::jsonb, 'verified') returning id::text`);
  patternId = pattern!.id;
  for (let i = 1; i <= 25; i += 1)
    await t.owner.db.execute(sql`
      insert into factor_snapshot (as_of, instrument_id, "values", close_ret, catalogue_version)
      values (${`2024-03-${String(i).padStart(2, '0')}`}, ${inst!.id}, '{}'::jsonb, ${i / 100}, 1)`);
  for (const [day, window] of [
    ['2024-03-12', 'discovery'],
    ['2024-03-14', 'holdout'],
    ['2024-03-16', 'fresh'],
  ] as const)
    await t.owner.db.execute(sql`
      insert into pattern_occurrence (pattern_id, user_id, instrument_id, as_of, "window", hit,
                                      max_runup, max_drawdown, forward_return)
      values (${patternId}, ${user!.id}, ${inst!.id}, ${day}, ${window}, true, 0.1, -0.1, 0.05)`);
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('event path fill (N499)', () => {
  it('fills discovery and holdout paths once, and leaves live occurrences alone', async () => {
    expect(await fillEventPathsPass(t.worker.db)).toEqual({
      patterns: 1,
      occurrences: 2,
      more: true,
    });
    expect(await fillEventPathsPass(t.worker.db)).toEqual({
      patterns: 0,
      occurrences: 0,
      more: false,
    });
    const rows = await t.owner.db.execute<{ window: string; n: number | null }>(sql`
      select "window", array_length(path, 1) as n from pattern_occurrence
      where pattern_id = ${patternId} order by as_of`);
    // Horizon 5: offsets -9 to +10.
    expect(rows).toEqual([
      { window: 'discovery', n: 20 },
      { window: 'holdout', n: 20 },
      { window: 'fresh', n: null },
    ]);
  });

  it('waits when an occurrence needs a path and the factor store is gone', async () => {
    await t.owner.db.execute(
      sql`update pattern_occurrence set path = null where pattern_id = ${patternId} and "window" = 'holdout'`,
    );
    await t.owner.db.execute(sql`truncate factor_snapshot`);
    expect(await fillEventPathsPass(t.worker.db)).toEqual({
      patterns: 0,
      occurrences: 0,
      more: true,
      skipped: 'no factor store',
    });
  });
});
