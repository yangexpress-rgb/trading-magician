import { execFileSync } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadFromStore, readStudyData } from './data';
import { ORB } from './definitions';
import { handCheck, type HandCheck } from './handcheck';
import { runPlant, type Calibration, type PlantLine } from './plant';
import { renderReport } from './report';
import { runAll, type Results } from './study';

/**
 * E1, run by hand on the Mac Studio:
 *
 *   load       the one read-only read (S&P 500 members, 1-minute + daily, 2016-2024); can stop and go on
 *   plant      the known answer on synthetic names; must pass before `run`
 *   handcheck  the independent recomputation of the sampled days; must pass before `run`
 *   run        the one try; refuses a second run
 *   report     report.md from the JSON files
 *
 * Only `load` opens the store. Everything is written under --dir, outside the repo.
 */

const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: 'string', default: join(homedir(), 'tm-scratch', 'orb-stocks-in-play') },
  },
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
  const stamp = () => ({ version: ORB.version, commit: commit(), at: new Date().toISOString() });
  switch (positionals[0]) {
    case 'load': {
      const m = await loadFromStore(dir, commit(), say);
      say(
        `store version ${m.storeVersion}, ${m.names} names, ${m.unpriced.length} stays with no company to price`,
      );
      return;
    }
    case 'plant': {
      const p = runPlant();
      for (const l of p.lines)
        say(
          `${l.copy}: ${l.grossBps.toFixed(2)} bps a trade over ${l.trades} trades, found ${l.found}`,
        );
      say(`calibration: ${p.calibration.above} of ${p.calibration.copies} above the 95th`);
      say(`known answer: ${p.passes ? 'pass' : 'FAIL'}`);
      await save('plant.json', { stamp: stamp(), ...p });
      return;
    }
    case 'handcheck': {
      const d = await readStudyData(dir);
      const h = handCheck(d.samples, d.days);
      say(`independent recomputation: ${h.agree} of ${h.samples} agree`);
      await save('handcheck.json', {
        stamp: { ...stamp(), storeVersion: d.manifest.storeVersion },
        ...h,
      });
      return;
    }
    case 'run': {
      if (await exists('results.json'))
        throw new Error('The try has run once already (results.json)');
      const plant = await readJson<{ passes: boolean }>('plant.json');
      if (!plant.passes) throw new Error('The known answer did not pass: nothing runs');
      const hand = await readJson<{ passes: boolean }>('handcheck.json');
      if (!hand.passes)
        throw new Error('The independent recomputation did not agree: nothing runs');
      const d = await readStudyData(dir);
      const r = runAll(d);
      for (const c of r.coverage.filter((x) => x.over))
        say(`COVERAGE: ${c.year} misses ${(c.share * 100).toFixed(2)}% of member-days`);
      say(
        `E1: ${r.verdict.label}; pooled ${r.verdict.pooledBps.toFixed(2)} bps a day at ${ORB.costsBps.verdict} bps, flip 95th ${r.flip.p95Bps.toFixed(2)}, random-20 95th ${r.random.p95Bps.toFixed(2)}, other reading ${r.verdict.otherBps.toFixed(2)}`,
      );
      await save('results.json', {
        stamp: { ...stamp(), storeVersion: d.manifest.storeVersion, data: d.manifest.files },
        ...r,
      });
      return;
    }
    case 'report': {
      const plant = await readJson<{
        passes: boolean;
        lines: PlantLine[];
        calibration: Calibration;
      }>('plant.json');
      const hand = await readJson<HandCheck>('handcheck.json');
      const { stamp: s, ...rest } = await readJson<Results & { stamp: { [k: string]: unknown } }>(
        'results.json',
      );
      await writeFile(join(dir, 'report.md'), renderReport(plant, hand, rest, s));
      say(`wrote ${join(dir, 'report.md')}`);
      return;
    }
    default:
      throw new Error('Steps: load | plant | handcheck | run | report');
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
  process.exit(1);
});
