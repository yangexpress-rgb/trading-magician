import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALL_SEED_RULES } from '../execution/alert-rules';
import { SETUP_DATASETS, SETUP_JOBS, SETUP_SWITCHES, type SetupJobSource } from './registry';

/**
 * Spec §6: every job that runs on the Studio or on Railway has a row, and a test fails if one is
 * added without a registry entry. These tests read the code that starts jobs and hold it to the
 * registry both ways.
 */

const ROOT = join(__dirname, '../../../..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const of = <K extends SetupJobSource['kind']>(kind: K) =>
  SETUP_JOBS.map((j) => j.source).filter(
    (s): s is Extract<SetupJobSource, { kind: K }> => s.kind === kind,
  );

describe('Setup registry', () => {
  it('has unique ids, and every link names a row', () => {
    const ids = SETUP_JOBS.map((j) => j.id);
    expect(new Set(ids).size).toBe(ids.length);
    const data = SETUP_DATASETS.map((d) => d.id);
    expect(new Set(data).size).toBe(data.length);
    const switches = SETUP_SWITCHES.map((s) => s.id);
    expect(new Set(switches).size).toBe(switches.length);
    for (const j of SETUP_JOBS)
      if (j.schedule.kind === 'with') expect(ids, j.id).toContain(j.schedule.job);
    for (const d of SETUP_DATASETS) if (d.updatedBy) expect(ids, d.id).toContain(d.updatedBy);
  });

  it("holds every job of the companion's job loop, and only those", () => {
    const loop = read('apps/companion/src/companion.ts');
    const names = [...loop.matchAll(/^\s+name: '([a-z-]+)',$/gm)].map((m) => m[1]);
    // The two named by constants.
    names.push(
      /FLOW_FILL_JOB = '([a-z-]+)'/.exec(read('apps/companion/src/flow.ts'))?.[1],
      /BACKTEST_JOB = '([a-z-]+)'/.exec(read('apps/companion/src/backtest-runner.ts'))?.[1],
    );
    expect(names.length).toBeGreaterThan(8);
    expect(new Set(of('companion').map((s) => s.job))).toEqual(new Set(names));
  });

  it("holds every loop Railway's worker starts, and only those", () => {
    const main = read('apps/worker/src/main.ts');
    const started = new Set([...main.matchAll(/= (start[A-Za-z]+)\(/g)].map((m) => m[1]));
    expect(started.size).toBeGreaterThan(20);
    expect(new Set(of('worker').map((s) => s.start))).toEqual(started);
  });

  it('times every worker loop and both crons under their own row (N911)', () => {
    const walk = (dir: string): string[] =>
      readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(join(dir, e.name))
          : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')
            ? [join(dir, e.name)]
            : [],
      );
    const code = walk('apps/worker/src')
      .map((f) => read(f))
      .join('\n');
    const timed = new Set([...code.matchAll(/setupRuns\.time\('([a-z.-]+)'/g)].map((m) => m[1]));
    for (const m of code.matchAll(/setupRuns\s*\.time\('([a-z.-]+)'/g)) timed.add(m[1]);
    for (const m of code.matchAll(/const \w+ = \(\) => setupRuns\.time\('([a-z.-]+)'/g))
      timed.add(m[1]);
    const rows = SETUP_JOBS.filter((j) => j.source.kind === 'worker').map((j) => j.id);
    for (const id of rows) expect(timed, id).toContain(id);
    for (const id of timed)
      expect(
        SETUP_JOBS.map((j) => j.id),
        id,
      ).toContain(id);
    expect(read('deploy/backup/backup.sh')).toContain("'railway.backup'");
    expect(read('apps/ml-trainer/trainer/__main__.py')).toContain("'railway.ml-trainer'");
  });

  it("holds every Railway cron, at Railway's own time", () => {
    const dir = join(ROOT, 'deploy/railway');
    const crons = new Map<string, string>();
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      const cron = (
        JSON.parse(readFileSync(join(dir, file), 'utf8')) as {
          deploy?: { cronSchedule?: string };
        }
      ).deploy?.cronSchedule;
      if (cron) crons.set(file.replace(/\.json$/, ''), cron);
    }
    expect(crons.size).toBeGreaterThan(0);
    const rows = SETUP_JOBS.filter((j) => j.source.kind === 'cron');
    expect(new Set(rows.map((j) => (j.source as { service: string }).service))).toEqual(
      new Set(crons.keys()),
    );
    for (const j of rows) {
      const [min, hour] = (crons.get((j.source as { service: string }).service) ?? '').split(' ');
      expect(j.schedule, j.id).toEqual(
        expect.objectContaining({
          kind: 'utc',
          at: `${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}`,
        }),
      );
    }
  });

  it('holds every launchd job on the Studio', () => {
    const plist = read('apps/market-store/launchd/com.tradingmagician.market-store.plist.template');
    const label = /<key>Label<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
    expect(of('launchd').map((s) => s.label)).toContain(label);
    expect(new Set(of('launchd').map((s) => s.label))).toEqual(new Set([label]));
  });

  it("names only alert rules the app has, and every one of the Studio's", () => {
    const keys = new Set(ALL_SEED_RULES.map((r) => r.key));
    for (const s of of('alert')) expect(keys, s.rule).toContain(s.rule);
    const studio = ['ml_host_silent', 'store_update_late', 'store_bars_differ', 'outlook_own_bars'];
    for (const rule of studio) expect(of('alert').map((s) => s.rule)).toContain(rule);
  });

  it("holds the outlook clock's tasks", () => {
    const clock = read('apps/companion/src/lab-outlook-clock.ts');
    for (const task of ['preopen', 'preclose']) expect(clock).toContain(`'${task}'`);
    for (const task of ['preopen', 'preclose', 'close', 'outcome', 'files', 'backup', 'awake'])
      expect(of('clock').map((s) => s.task)).toContain(task);
  });
});
