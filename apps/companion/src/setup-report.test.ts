import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SetupReport } from '@tm/domain';
import type postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { buildSetupReport, resultLine, setupJobId, SetupTracker } from './setup-report';

const noStore = (async () => {
  throw new Error('relation "lab.pattern_list" does not exist');
}) as unknown as postgres.Sql;

describe("Patterns › Setup's report (N909)", () => {
  it('maps companion jobs to registry rows', () => {
    expect(setupJobId('hello')).toBe('studio.checkin');
    expect(setupJobId('lab-runs')).toBe('studio.discovery');
    expect(setupJobId('backtests')).toBe('studio.backtests');
    expect(setupJobId('step:lab-copy')).toBe('studio.lab-copy');
    expect(setupJobId('nothing')).toBeUndefined();
  });

  it('times runs, keeps the last real one when a call finds nothing to do', async () => {
    let t = Date.parse('2026-12-27T15:00:00Z');
    const tracker = new SetupTracker(() => new Date((t += 1000)));
    await tracker.time(
      'studio.lab-copy',
      async () => 1,
      () => 'copied',
    );
    const first = tracker.jobs()[0];
    expect(first).toMatchObject({ ok: true, result: 'copied', running: false });
    await tracker.time(
      'studio.lab-copy',
      async () => 0,
      () => null,
    );
    expect(tracker.jobs()[0]).toEqual(first);
    await expect(
      tracker.time('studio.lab-copy', async () => {
        throw new Error('failed at /Users/someone/x');
      }),
    ).rejects.toThrow();
    expect(tracker.jobs()[0]).toMatchObject({ ok: false, result: 'failed at ~/x' });
    expect(resultLine({ barsFetched: 3, skipped: 'not the research producer', x: {} })).toBe(
      'barsFetched 3, skipped: not the research producer',
    );
  });

  it('reads the switches from their files, with nothing private in the report', async () => {
    const home = await mkdtemp(join(tmpdir(), 'tm-setup-'));
    await writeFile(
      join(home, 'lab-bars.json'),
      JSON.stringify({ bar_source: 'market_store', outlook_bar_source: 'market_store' }),
    );
    await writeFile(join(home, 'lab-copy.json'), JSON.stringify({ on: true, accept: ['APTV'] }));
    await mkdir(join(home, 'lab', 'ml', 'outlook'), { recursive: true });
    await writeFile(
      join(home, 'lab', 'ml', 'outlook', 'inputs.json'),
      JSON.stringify({
        version: 'corrected-1',
        manifest_sha256: '7f464f57aaaa',
        since: '2026-12-27T05:02:00+00:00',
      }),
    );
    const tracker = new SetupTracker();
    tracker.start('studio.checkin');
    const report = await buildSetupReport({
      home,
      sql: noStore,
      labRunSlots: 4,
      backtestSlots: null,
      backupDir: undefined,
      tracker,
    });
    expect(SetupReport.parse(report)).toEqual(report);
    const value = (id: string) => report.switches.find((s) => s.id === id)?.value;
    expect(value('outlook.bars')).toBe('market_store');
    expect(value('research.bars')).toBe('market_store');
    expect(value('lab.copy')).toBe('on');
    expect(value('outlook.fit')).toBe('corrected-1');
    expect(value('lab.members')).toBeUndefined();
    expect(value('studio.backtest_slots')).toBe('off');
    expect(report.switches.find((s) => s.id === 'outlook.fit')?.since).toBe(
      '2026-12-27T05:02:00.000Z',
    );
    expect(report.data.find((d) => d.id === 'outlook_fit')?.version).toBe(
      'corrected-1 (manifest 7f464f57)',
    );
    expect(report.data.find((d) => d.id === 'ml_backup')?.note).toMatch(/no copy outside/);
    // The hello is the check-in itself: it never reports itself as running.
    expect(report.jobs.find((j) => j.id === 'studio.checkin')).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain(home);
  });
});
