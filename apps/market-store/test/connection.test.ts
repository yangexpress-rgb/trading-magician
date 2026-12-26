import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect, serverFromUrl } from '../src/db';
import { withRunLock } from '../src/run';

const url = process.env.TEST_DATABASE_URL;

/**
 * N841: a long update holds its lock on a reserved connection. The driver's own age limit
 * (30 to 60 minutes; here one second, through its environment setting) must not apply to it:
 * closing the connections afterwards would then wait forever and the command would never exit.
 */
describe.skipIf(!url)('closing after a long run', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('ends once the run lock was held past the age limit', async () => {
    vi.stubEnv('PGMAX_LIFETIME', '1');
    const sql = connect(serverFromUrl(url as string), 'postgres');
    await withRunLock(sql, async () => {
      await sql`SELECT 1`;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    });
    const ended = await Promise.race([
      sql.end().then(() => 'ended'),
      new Promise((resolve) => setTimeout(resolve, 3_000, 'still waiting')),
    ]);
    expect(ended).toBe('ended');
  }, 15_000);
});
