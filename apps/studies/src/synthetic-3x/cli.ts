import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fetchDtb3, loadFromStore, readStudyData } from './data';
import { DEFINITIONS } from './definitions';
import { definitionHash, machineOf, MACHINE_NAMES } from './machines';
import { renderReport } from './report';
import { beforeClose, checkFunds, checkMachines, compareAll, history, mix, try2 } from './study';

/**
 * Synthetic 3x study, run by hand on the Mac Studio:
 *
 *   load         one read-only copy of NDX, VIX and the QQQ/TQQQ/SQQQ daily bars from the store
 *   fetch-dtb3   the one approved fetch: FRED DTB3 with the owner's saved key (never printed)
 *   check        synthetic funds vs real from 2016; both machines on real and synthetic bars
 *   history      S00123 and S00127 on 2000-2015 by year, delays 0-3, vs holding TQQQ/QQQ/cash
 *   before-close the before-the-close estimate (ONE of the eight declared tries)
 *   compare      the vol-target allocation beside S00123 and S00127, delays 0-3, all three periods
 *   try2         try 2 of 8: S00123 with banded TQQQ weights (try2.ts), in the declared order
 *   mix          S00123 and the vol-target allocation half and half, yearly rebalance (no try)
 *   report       report.md from the JSON files
 *
 * Only `load` opens the store and only `fetch-dtb3` goes to the network. Everything is written
 * under --dir, outside the repo.
 */

const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: { dir: { type: 'string', default: join(homedir(), 'tm-scratch', 'synthetic-3x') } },
});
const dir = resolve(options.dir);
const say = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);
const save = async (name: string, value: unknown) => {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
  say(`wrote ${join(dir, name)}`);
};

function commit(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

const stamp = async () => {
  const d = await readStudyData(dir);
  return {
    d,
    stamp: {
      version: DEFINITIONS.version,
      commit: commit(),
      snapshot: d.manifest.sha256,
      machines: Object.fromEntries(MACHINE_NAMES.map((m) => [m, definitionHash(machineOf(m))])),
      at: new Date().toISOString(),
    },
  };
};

async function main() {
  const step = positionals[0];
  switch (step) {
    case 'load': {
      const m = await loadFromStore(dir, commit());
      say(`store version ${m.storeVersion}`);
      for (const [k, s] of Object.entries(m.series))
        say(`${k}: ${s.bars} bars, ${s.first} to ${s.last}`);
      return;
    }
    case 'fetch-dtb3': {
      const r = await fetchDtb3(dir);
      say(`DTB3: ${r.rows} readings, ${r.first} to ${r.last}`);
      return;
    }
    case 'check': {
      const { d, stamp: s } = await stamp();
      const funds = checkFunds(d);
      for (const c of funds.checks)
        say(
          `${c.fund}: spread ${c.spreadPct}%, corr ${c.correlation.all.toFixed(4)}, worst year ${c.worstYearGapPts.toFixed(2)} pts, ${c.pass ? 'pass' : 'FAIL'}`,
        );
      const machines = checkMachines(d, funds.spreads);
      for (const m of machines)
        say(
          `${m.machine} ${m.window}: real ${m.real.returnPct.toFixed(2)}% / DD ${m.real.maxDrawdownPct.toFixed(2)} (app ${m.app.returnPct} / ${m.app.maxDrawdownPct}) ${m.matchesApp ? 'matches' : 'DIFFERS'}`,
        );
      await save('check.json', { stamp: s, funds, machines });
      return;
    }
    case 'history': {
      const { d, stamp: s } = await stamp();
      const { spreads } = checkFunds(d);
      const h = history(d, spreads);
      for (const r of h.runs)
        say(
          `${r.machine} k=${r.delay}${r.collar ? ' collar' : ''}: ${r.whole.returnPct.toFixed(1)}% DD ${r.whole.maxDrawdownPct.toFixed(1)}`,
        );
      await save('history.json', { stamp: s, spreads, ...h });
      return;
    }
    case 'before-close': {
      const { d, stamp: s } = await stamp();
      const runs = beforeClose(d);
      for (const r of runs)
        say(
          `${r.machine} ${r.window}: next open ${r.nextOpen.returnPct.toFixed(1)}%/${r.nextOpen.maxDrawdownPct.toFixed(1)}, deciding close ${r.decidingClose.returnPct.toFixed(1)}%/${r.decidingClose.maxDrawdownPct.toFixed(1)}`,
        );
      await save('before-close.json', { stamp: s, try: 'one of the eight declared tries', runs });
      return;
    }
    case 'compare': {
      const { d, stamp: s } = await stamp();
      const { spreads } = checkFunds(d);
      const c = compareAll(d, spreads);
      for (const r of c.runs)
        say(
          `${r.strategy} ${r.period} k=${r.delay}: ${r.figures.returnPct.toFixed(1)}% DD ${r.figures.maxDrawdownPct.toFixed(1)}`,
        );
      await save('compare.json', { stamp: s, spreads, ...c });
      return;
    }
    case 'try2': {
      const { d, stamp: s } = await stamp();
      const { spreads } = checkFunds(d);
      const t = try2(d, spreads);
      const f = (x: {
        returnPct: number;
        maxDrawdownPct: number;
        returnPerDrawdown: number | null;
      }) =>
        `${x.returnPct.toFixed(1)}%/${x.maxDrawdownPct.toFixed(1)}/${x.returnPerDrawdown?.toFixed(2) ?? 'n/a'}`;
      for (const p of t.periods) {
        say(
          `${p.period}: better ${p.better}, steadier ${p.steadier}, band sessions ${JSON.stringify(p.bandSessions)}`,
        );
        p.base.forEach((b, k) =>
          say(
            `  k=${k} S00123 ${f(b)} | banded ${f(p.banded[k] as typeof b)} (switches ${b.switches} / ${(p.banded[k] as typeof b).switches})`,
          ),
        );
      }
      say(`kept: ${t.kept}`);
      await save('try2.json', { stamp: s, try: 'try 2 of 8, declared before it ran', ...t });
      return;
    }
    case 'mix': {
      const { d, stamp: s } = await stamp();
      const { spreads } = checkFunds(d);
      const m = mix(d, spreads);
      const f = (x: {
        returnPct: number;
        maxDrawdownPct: number;
        returnPerDrawdown: number | null;
      }) =>
        `${x.returnPct.toFixed(1)}%/${x.maxDrawdownPct.toFixed(1)}/${x.returnPerDrawdown?.toFixed(2) ?? 'n/a'}`;
      for (const r of m.rows)
        say(
          `${r.period} k=${r.delay}: S00123 ${f(r.S00123)} | vol-target ${f(r.volTarget)} | half ${f(r.half)} (${r.rebalances} rebalances)`,
        );
      await save('mix.json', { stamp: s, ...m });
      return;
    }
    case 'report': {
      const text = await renderReport(dir);
      await writeFile(join(dir, 'report.md'), text);
      say(`wrote ${join(dir, 'report.md')}`);
      return;
    }
    default:
      throw new Error(
        'Steps: load | fetch-dtb3 | check | history | before-close | compare | try2 | mix | report',
      );
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
  process.exit(1);
});
