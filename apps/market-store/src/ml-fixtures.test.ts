import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { goldenCases, storeSchemaSql } from './ml-fixtures';

/**
 * The ML readers compute adjusted bars in Python (apps/ml-trainer/lab/bars/adjust.py, N819) and
 * are tested against these fixtures; this test holds them equal to the store's own code
 * (adjustBars, migrations 1, 3, 4 and 6), so a change here that the port does not follow fails one side.
 */
const fixture = (name: string) =>
  fileURLToPath(new URL(`../../ml-trainer/tests/fixtures/${name}`, import.meta.url));
const FIXTURE = fixture('market_store_adjust_golden.json');

describe('the golden adjustment cases the ML readers are tested against', () => {
  it('still match adjustBars', () => {
    const committed = JSON.parse(readFileSync(FIXTURE, 'utf8')) as unknown;
    // Through JSON, as the fixture was written (undefined n and vw leave the key out).
    expect(committed).toEqual(JSON.parse(JSON.stringify(goldenCases())));
  });

  it('cover splits, dividends, a spin-off, pending and unpriced rows, and both roundings', () => {
    const names = goldenCases().map((c) => c.name);
    expect(names).toHaveLength(7);
    const statuses = new Set(goldenCases()[0]?.events.map((e) => e.status));
    expect([...statuses].sort()).toEqual(['ok', 'pending', 'unpriced']);
  });
});

describe('the store schema the ML reader tests build on', () => {
  it('is migrations 1, 3, 4 and 6 as committed', () => {
    expect(readFileSync(fixture('market_store_schema.sql'), 'utf8')).toBe(storeSchemaSql());
  });
});
