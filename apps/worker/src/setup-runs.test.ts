import { describe, expect, it } from 'vitest';
import { SetupRunLog } from './setup-runs';

describe("Railway's run times for Patterns › Setup (N911)", () => {
  it('keeps the newest pass of each loop until it is sent, and still throws', async () => {
    let t = Date.parse('2026-12-27T18:00:00Z');
    const log = new SetupRunLog(() => new Date((t += 1000)));
    expect(await log.time('railway.news', async () => 3)).toBe(3);
    await log.time('railway.news', async () => 4);
    await expect(
      log.time('railway.storage', async () => {
        throw new Error('disk full at /Users/someone/x');
      }),
    ).rejects.toThrow('disk full');
    const pending = log.pending();
    expect(pending.map((r) => [r.jobId, r.ok])).toEqual([
      ['railway.news', true],
      ['railway.storage', false],
    ]);
    expect(pending[0]?.start).toBe('2026-12-27T18:00:03.000Z');
    expect(pending[1]?.result).not.toContain('/Users/');
  });
});
