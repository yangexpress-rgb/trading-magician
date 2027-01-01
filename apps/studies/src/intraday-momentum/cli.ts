import { execFileSync } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadFromStore, readStudyData } from './data';
import { DEFINITIONS } from './definitions';
import { plantPasses, type Calibration, type PlantLine } from './plant';
import { renderReport } from './report';
import { plants, runAll, type Results } from './study';

/**
 * Intraday momentum study, run by hand on the Mac Studio:
 *
 *   load     the one read-only read of SPY, QQQ, TLT, TQQQ (1-minute + daily) and the VIX
 *   plant    the known answers; must pass before `run`
 *   run      every try once (A1-SPY, A1-QQQ, A1-TLT, the TQQQ line, A2); refuses a second run
 *   report   report.md from the JSON files
 *
 * Only `load` opens the store. Everything is written under --dir, outside the repo.
 */

const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: { dir: { type: 'string', default: join(homedir(), 'tm-scratch', 'intraday-momentum') } },
});
const dir = resolve(options.dir);
const say = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);
const exists = (name: string) =>
  access(join(dir, name)).then(
    () => true,
    () => false,
  );
const save = async (name: string, value: unknown) => {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
  say(`wrote ${join(dir, name)}`);
};
const readJson = async <T>(name: string) =>
  JSON.parse(await readFile(join(dir, name), 'utf8')) as T;

function commit(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

async function main() {
  const step = positionals[0];
  switch (step) {
    case 'load': {
      const m = await loadFromStore(dir, commit(), say);
      say(`store version ${m.storeVersion}`);
      for (const [k, s] of Object.entries(m.files))
        say(`${k}: ${s.rows} rows, ${s.first} to ${s.last}`);
      return;
    }
    case 'plant': {
      const d = await readStudyData(dir);
      const { lines, calibrations } = plants(d);
      for (const c of calibrations)
        say(`${c.rule} calibration: ${c.above} of ${c.copies} no-effect copies above the 95th`);
      for (const l of lines)
        say(
          `${l.rule} ${l.copy}: ${l.meanBps.toFixed(2)} bps vs 95th ${l.p95Bps.toFixed(2)}, found ${l.found}`,
        );
      const passes = plantPasses(lines, calibrations);
      say(`known answers: ${passes ? 'pass' : 'FAIL'}`);
      await save('plant.json', {
        stamp: {
          version: DEFINITIONS.version,
          commit: commit(),
          data: d.manifest.files,
          at: new Date().toISOString(),
        },
        passes,
        lines,
        calibrations,
      });
      return;
    }
    case 'run': {
      if (await exists('results.json'))
        throw new Error('The tries have run once already (results.json)');
      const plant = await readJson<{ passes: boolean }>('plant.json');
      if (!plant.passes) throw new Error('The known answers did not pass: nothing runs');
      const d = await readStudyData(dir);
      const r = runAll(d);
      for (const a of r.a1)
        say(
          `${a.name}: pooled ${a.pooled.meanBps.middle.toFixed(2)} bps at 1 bp (t ${a.pooled.t.middle.toFixed(1)}), 95th ${a.control.p95Bps.toFixed(2)}, ${a.verdict ? (a.verdict.holds ? 'holds' : 'does not hold') : 'description'}`,
        );
      say(
        `A2: pooled Sharpe ${r.a2.pooled.middle.sharpe.toFixed(2)} at 1 bp, reproduces ${r.a2.reproduces.yes}`,
      );
      await save('results.json', {
        stamp: {
          version: DEFINITIONS.version,
          commit: commit(),
          data: d.manifest.files,
          at: new Date().toISOString(),
        },
        ...r,
      });
      return;
    }
    case 'report': {
      const plant = await readJson<{
        passes: boolean;
        lines: PlantLine[];
        calibrations: Calibration[];
      }>('plant.json');
      const results = await readJson<Results & { stamp: Record<string, unknown> }>('results.json');
      const { stamp, ...rest } = results;
      await writeFile(join(dir, 'report.md'), renderReport(plant, rest, stamp));
      say(`wrote ${join(dir, 'report.md')}`);
      return;
    }
    default:
      throw new Error('Steps: load | plant | run | report');
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
  process.exit(1);
});
