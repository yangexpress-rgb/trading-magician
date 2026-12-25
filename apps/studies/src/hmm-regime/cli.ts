import { execFileSync, fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ARMS, backtestInputs, placeboShifts, type Arm } from './arms';
import { loadFromStore, missingDays, priceJumps, readSnapshot, type Manifest } from './data';
import { DEFINITIONS, definitionsHash } from './definitions';
import frozen from './frozen.json' with { type: 'json' };
import { lookaheadDates, lookaheadTest, regimeSeries, type RegimeSeries } from './regime';
import {
  coverageOf,
  decisionStress,
  entriesOf,
  judge,
  runArm,
  runPackage,
  sampleSessions,
  shifted,
  summarise,
  type Figures,
  type Verdict,
} from './runs';
import {
  stage1Report,
  stage2Report,
  type RegimeReport,
  type Stage1File,
  type Stage2File,
} from './report';
import { countStage1, describeFits } from './stage1';

/**
 * HMM regime filter study (spec v1 as amended by v1.1), run by hand on the Mac Studio:
 *
 *   load        one read-only copy of the store's daily bars, through 2024-12-31
 *   regime      fits, filtered probabilities, the switch and the look-ahead test
 *   check       S00402's calendar-year runs, to compare with the app's stored ones
 *   stage1      counts only
 *   stage2      the six arms (needs frozen.json to hold the definitions' sha256)
 *   placebos    arm E with its stress series shifted; can be stopped and started again
 *   verdict     the pass rule
 *   report      stage1.md and, once there is a verdict, stage2.md
 *
 * Only `load` opens the store. Everything is written under --dir.
 */

const SELF = fileURLToPath(import.meta.url);
const HEAP_MB = 6_144;

const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: 'string', default: join(homedir(), 'tm-hmm-regime') },
    workers: { type: 'string', default: '4' },
    runs: { type: 'string', default: String(DEFINITIONS.placebo.runs) },
  },
});
const dir = resolve(options.dir);
const file = (name: string) => join(dir, name);
const say = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);
const save = async (name: string, value: unknown) => {
  await mkdir(dir, { recursive: true });
  await writeFile(file(name), `${JSON.stringify(value, null, 2)}\n`);
  say(`wrote ${file(name)}`);
};
const read = async <T>(name: string) => JSON.parse(await readFile(file(name), 'utf8')) as T;

function commit(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** What every output carries, so a number can be traced to its rules, code and data. */
const stamp = (snapshot: string) => ({
  definitions: definitionsHash(),
  commit: commit(),
  snapshot,
  at: new Date().toISOString(),
});

interface RegimeFile {
  passed: boolean;
  series: RegimeSeries;
}

/** Reads an earlier step's output, refused when it came from other definitions or other data. */
async function readStep<T>(name: string, snapshot: string): Promise<T> {
  const r = await read<T & { definitions: string; snapshot: string }>(name);
  if (r.definitions !== definitionsHash() || r.snapshot !== snapshot)
    throw new Error(`${name} was made with other definitions or other data`);
  return r;
}

async function readRegime(snapshot: string): Promise<RegimeSeries> {
  const r = await readStep<RegimeFile>('regime.json', snapshot);
  if (!r.passed) throw new Error('The look-ahead test did not pass: no result may be read');
  return r.series;
}

function requireFreeze() {
  if (frozen.sha256 !== definitionsHash())
    throw new Error('The definitions are not frozen: frozen.json does not hold their sha256');
}

async function regime() {
  const s = await readSnapshot(dir);
  const series = regimeSeries(s.index);
  say(`fitted ${series.fits.length} years`);
  const look = lookaheadTest(s.index, series, lookaheadDates(series.days));
  const three = regimeSeries(s.index, DEFINITIONS.model.describedStates);
  await save('regime.json', {
    ...stamp(s.manifest.sha256),
    passed: look.passed,
    fits: describeFits(series),
    described: describeFits(three),
    lookahead: look,
    series,
    threeStates: { days: three.days, probability: three.probability, stress: three.stress },
  });
  say(`look-ahead test: ${look.passed ? 'passed' : 'FAILED'} on ${look.cuts.length} dates`);
  if (!look.passed) process.exitCode = 1;
}

/** The app's stored S00402 runs that end by 2024 (made 2026-12-18), as the snapshot gives them. */
const STORED = [
  { id: 'c2d828c4', from: '2021-12-31', to: '2022-12-31', trades: 7, finalEquity: '10050.01' },
  { id: 'e2a77eec', from: '2022-12-31', to: '2023-12-31', trades: 31, finalEquity: '11480.44' },
  { id: '15073d08', from: '2023-12-31', to: '2024-12-31', trades: 92, finalEquity: '12583.06' },
];

async function check() {
  const s = await readSnapshot(dir);
  const rows = [];
  for (const run of STORED) {
    const r = await runPackage(s, backtestInputs({ from: run.from, to: run.to }));
    rows.push({
      ...run,
      here: { trades: r.metrics.cycles, finalEquity: r.metrics.finalEquity },
    });
    say(
      `${run.id}: stored ${run.trades} trades ${run.finalEquity}, here ${r.metrics.cycles} trades ${r.metrics.finalEquity}`,
    );
  }
  await save('check.json', { ...stamp(s.manifest.sha256), rows });
}

async function stage1() {
  const s = await readSnapshot(dir);
  const series = await readRegime(s.manifest.sha256);
  const sessions = sampleSessions(s);
  const stress = decisionStress(series, sessions);
  const started = Date.now();
  const r = runArm(s, 'C', sessions, stress, series.days);
  const seconds = (Date.now() - started) / 1000;
  const packaged = await runPackage(s);
  if (packaged.metrics.finalEquity !== r.metrics.finalEquity)
    throw new Error('Arm C differs from the same rules run as an app package');
  // Only the days the entries were decided on leave this function.
  const entries = entriesOf(r).map(({ decided, symbol }) => ({ decided, symbol }));
  const counts = countStage1(sessions, stress, entries);
  const jumps = priceJumps(s);
  await save('stage1.json', {
    ...stamp(s.manifest.sha256),
    secondsPerRun: seconds,
    counts,
    entries,
    members: s.universe.members.length,
    leftOut: s.universe.leftOut,
    cut: s.cut,
    missing: missingDays(s, sessions),
    coverage: coverageOf(s).warnings,
    engineWarnings: r.warnings,
    priceJumps: jumps,
    // An entry whose year of look-back holds such a move may have been picked on a wrong price.
    entriesAfterJump: entries.filter((e) =>
      jumps.some(
        (j) =>
          j.symbol === e.symbol &&
          j.day <= e.decided &&
          Date.parse(e.decided) - Date.parse(j.day) < 372 * 86_400_000,
      ),
    ),
  });
  say(
    `stage 1: ${counts.entriesInStress} of ${counts.entries} entries in stress, in ${counts.spellsWithEntries} of ${counts.spells.length} spells: ${counts.passed ? 'go on' : 'cannot be judged'} (${seconds.toFixed(1)} s a run)`,
  );
}

async function stage2() {
  requireFreeze();
  const s = await readSnapshot(dir);
  if (!(await readStep<Stage1File>('stage1.json', s.manifest.sha256)).counts.passed)
    throw new Error('Stage 1 did not pass: stage 2 may not run');
  const series = await readRegime(s.manifest.sha256);
  const sessions = sampleSessions(s);
  const stress = decisionStress(series, sessions);
  const arms: Partial<Record<Arm, unknown>> = {};
  for (const arm of ARMS) {
    const r = runArm(s, arm, sessions, stress, series.days);
    arms[arm] = {
      ...summarise(r),
      entries: entriesOf(r),
      equity: r.equity.map((p) => [p.time.slice(0, 10), p.equity]),
      warnings: r.warnings,
    };
    say(`arm ${arm}: done`);
  }
  await save('stage2.json', { ...stamp(s.manifest.sha256), arms });
}

interface PlaceboRow {
  shift: number;
  figures: Figures;
}

/** Rows already run under these definitions and this snapshot; others stop the command. */
async function placeboRows(snapshot: string): Promise<PlaceboRow[]> {
  if (!existsSync(file('placebos.jsonl'))) return [];
  const lines = (await readFile(file('placebos.jsonl'), 'utf8')).split('\n').filter(Boolean);
  return lines.map((l) => {
    const row = JSON.parse(l) as PlaceboRow & { definitions: string; snapshot: string };
    if (row.definitions !== definitionsHash() || row.snapshot !== snapshot)
      throw new Error('placebos.jsonl holds rows of other definitions or data');
    return row;
  });
}

async function placebos() {
  requireFreeze();
  const manifest = await read<{ sha256: string }>('manifest.json');
  const sessions = (await readStep<Stage1File>('stage1.json', manifest.sha256)).counts.sessions;
  const done = new Set((await placeboRows(manifest.sha256)).map((r) => r.shift));
  const queue = placeboShifts(sessions, Number(options.runs)).filter((x) => !done.has(x));
  say(`${done.size} placebos done, ${queue.length} to run on ${options.workers} workers`);
  let finished = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(Number(options.workers), queue.length) },
      () =>
        new Promise<void>((done_, fail) => {
          const child = fork(SELF, ['placebo-worker', '--dir', dir], {
            execArgv: [...process.execArgv, `--max-old-space-size=${HEAP_MB}`],
          });
          const next = () => {
            const shift = queue.shift();
            if (shift === undefined) child.disconnect();
            else child.send(shift);
          };
          child.on('message', (m: PlaceboRow | 'ready') => {
            if (m === 'ready') return next();
            finished++;
            if (finished % 20 === 0) say(`${finished} placebos run, ${queue.length} waiting`);
            void appendFile(
              file('placebos.jsonl'),
              `${JSON.stringify({ ...m, definitions: definitionsHash(), snapshot: manifest.sha256 })}\n`,
            ).then(next, fail);
          });
          child.on('error', fail);
          child.on('exit', (code) =>
            code === 0 ? done_() : fail(new Error(`A placebo worker ended with ${code}`)),
          );
        }),
    ),
  );
  say(`placebos: ${finished} run now`);
}

async function placeboWorker() {
  requireFreeze();
  const s = await readSnapshot(dir);
  const series = await readRegime(s.manifest.sha256);
  const sessions = sampleSessions(s);
  const stress = decisionStress(series, sessions);
  process.on('message', (shift: number) => {
    const r = runArm(s, 'E', sessions, shifted(stress, shift), series.days);
    process.send?.({ shift, figures: summarise(r).all } satisfies PlaceboRow);
  });
  process.send?.('ready');
}

async function verdict() {
  requireFreeze();
  const { sha256 } = await read<Manifest>('manifest.json');
  const two = await readStep<Stage2File>('stage2.json', sha256);
  const rows = await placeboRows(sha256);
  const sessions = (await readStep<Stage1File>('stage1.json', sha256)).counts.sessions;
  const wanted = placeboShifts(sessions, Number(options.runs));
  const byShift = new Map(rows.map((r) => [r.shift, r.figures]));
  const figures = wanted.map((shift) => {
    const f = byShift.get(shift);
    if (!f) throw new Error(`The placebo shifted by ${shift} has not run`);
    return f;
  });
  const v = judge(two.arms.C.all, two.arms.E.all, two.arms.F.all, figures, DEFINITIONS.passRule);
  await save('verdict.json', { ...stamp(sha256), placebos: figures.length, ...v });
  for (const c of v.checks) say(`${c.passed ? 'yes' : 'NO '} ${c.name}: ${c.value} (${c.needed})`);
  say(v.passed ? 'PASS' : 'FAIL');
}

async function report() {
  const m = await read<Manifest>('manifest.json');
  const one = await readStep<Stage1File>('stage1.json', m.sha256);
  const write = async (name: string, text: string) => {
    await writeFile(file(name), text);
    say(`wrote ${file(name)}`);
  };
  await write(
    'stage1.md',
    stage1Report(one, await readStep<RegimeReport>('regime.json', m.sha256), m),
  );
  if (!existsSync(file('verdict.json'))) return;
  await write(
    'stage2.md',
    stage2Report(
      await readStep<Stage2File>('stage2.json', m.sha256),
      one,
      await readStep<Verdict & { placebos: number }>('verdict.json', m.sha256),
      m,
    ),
  );
}

const COMMANDS: Record<string, () => Promise<void>> = {
  load: async () => {
    const m = await loadFromStore(dir, commit());
    say(
      `store version ${m.storeVersion}: ${m.membersWithBars} of ${m.members} members with bars, ${m.bars} bars, SPX ${m.spx.first} to ${m.spx.last}, VIX ${m.vix.first} to ${m.vix.last}`,
    );
  },
  regime,
  check,
  stage1,
  stage2,
  placebos,
  'placebo-worker': placeboWorker,
  verdict,
  report,
  hash: () => Promise.resolve(void say(definitionsHash())),
};

const command = COMMANDS[positionals[0] ?? ''];
if (!command) {
  process.stderr.write(`Commands: ${Object.keys(COMMANDS).join(', ')}\n`);
  process.exitCode = 2;
} else await command();
