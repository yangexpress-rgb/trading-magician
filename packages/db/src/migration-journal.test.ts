import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER } from './migrate';

/**
 * Drizzle applies a migration only when its journal `when` is later than the
 * last applied one's, so a migration numbered after another but stamped
 * earlier is silently skipped on a database that already has the other
 * (migration 0134 on staging, 2026-12-01). Each entry must be stamped after
 * the one before it.
 */
describe('migration journal', () => {
  it('stamps every migration later than the one before it', () => {
    const journal = JSON.parse(
      readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const out: string[] = [];
    journal.entries.forEach((e, i) => {
      const before = journal.entries[i - 1];
      if (before && e.when <= before.when) out.push(`${e.tag} is stamped before ${before.tag}`);
    });
    expect(out).toEqual([]);
  });
});
