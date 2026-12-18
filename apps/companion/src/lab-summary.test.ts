import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { mlSummaryFile, readMlSummary, refreshMlSummary, resetMlSummaryRetry } from './lab-summary';

describe('Pattern Lab daily summary (ADR 0213)', () => {
  beforeEach(() => resetMlSummaryRetry());

  it('builds when the file is missing, skips when it exists and no Parquet was built', async () => {
    const home = await mkdtemp(join(tmpdir(), 'tm-summary-'));
    const file = mlSummaryFile(home);
    let builds = 0;
    const job = {
      file,
      build: async () => {
        builds += 1;
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({ version: 1, asOf: '2026-12-17' }));
        return { code: 0, tail: ['{"asOf":"2026-12-17"}'] };
      },
    };
    expect(await refreshMlSummary(job, false)).toBe('built');
    expect(await refreshMlSummary(job, false)).toBe('skipped');
    expect(await refreshMlSummary(job, true)).toBe('built');
    expect(builds).toBe(2);
    expect(await readMlSummary(file)).toEqual({ version: 1, asOf: '2026-12-17' });
  });

  it('waits an hour after a failed build unless a new Parquet build came', async () => {
    const home = await mkdtemp(join(tmpdir(), 'tm-summary-'));
    let clock = 1_000_000;
    let builds = 0;
    const job = {
      file: mlSummaryFile(home),
      build: async () => {
        builds += 1;
        return { code: 1, tail: ['no Parquet years'] };
      },
    };
    expect(await refreshMlSummary(job, false, undefined, () => clock)).toBe('failed');
    clock += 60_000;
    expect(await refreshMlSummary(job, false, undefined, () => clock)).toBe('skipped');
    expect(await refreshMlSummary(job, true, undefined, () => clock)).toBe('failed');
    clock += 3_600_001;
    expect(await refreshMlSummary(job, false, undefined, () => clock)).toBe('failed');
    expect(builds).toBe(3);
  });

  it('reads nothing from a missing or broken file', async () => {
    const home = await mkdtemp(join(tmpdir(), 'tm-summary-'));
    const file = mlSummaryFile(home);
    expect(await readMlSummary(file)).toBeNull();
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '{not json');
    expect(await readMlSummary(file)).toBeNull();
  });
});
