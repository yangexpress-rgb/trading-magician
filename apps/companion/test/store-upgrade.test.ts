import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLocalStore } from '../src/store';
import { freePort } from './free-port';

/**
 * A store made by an earlier companion already has the `companion` schema
 * when newer Research Store migrations run. The local login is also named
 * `companion`, so without a pinned search path those migrations put their
 * tables in `companion` and the functions pinned to `public` fail (N500).
 * Postgres refuses to run as root, so the test is skipped there.
 */

const isRoot = process.getuid?.() === 0;
const port = await freePort();
let dir: string;

describe.skipIf(isRoot)('local store upgrade with the companion schema present', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tm-companion-upgrade-'));
    await chmod(dir, 0o700);
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('applies every Research Store migration in public', async () => {
    const options = { home: join(dir, 'home'), port, password: 'test-only' };
    const first = await startLocalStore(options);
    // Stand in for a store whose research tables predate the newer migrations:
    // the companion schema stays, the research tables and their record go.
    await first.sql.unsafe('DROP SCHEMA public CASCADE');
    await first.sql.unsafe('CREATE SCHEMA public');
    await first.sql.unsafe('DROP SCHEMA IF EXISTS drizzle CASCADE');
    await first.stop();

    const store = await startLocalStore(options);
    try {
      const placed = await store.sql<{ table_schema: string; table_name: string }[]>`
        select table_schema, table_name from information_schema.tables
        where table_name in ('pattern_occurrence', 'backtest_position_page', 'factor_coverage_report')
        order by table_name`;
      expect(placed).toEqual([
        { table_schema: 'public', table_name: 'backtest_position_page' },
        { table_schema: 'public', table_name: 'factor_coverage_report' },
        { table_schema: 'public', table_name: 'pattern_occurrence' },
      ]);
      const ids = await store.sql`select * from research_user_ids()`;
      expect(ids).toEqual([]);
    } finally {
      await store.stop();
    }
  }, 120_000);
});
