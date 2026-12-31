import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { dailyKey, loadFromStore, readSnapshot, SPY_ID, type StudyData } from './data';
import { DRAFTS, POOL_PERCENT, RULES, S00511_RUNS, WINDOWS } from './definitions';
import { regimeGate, runDraft, runS00511 } from './engine';
import {
  agreement,
  chain,
  figures,
  realTrades,
  spyWindow,
  withinT2,
  type Agreement,
  type RealTrade,
  type RunFigures,
} from './report';

/**
 * Longan/Brooks v2, Track A, run by hand on the Mac Studio:
 *
 *   load            the one read-only copy of the store's daily bars (into --dir)
 *   check           S00511 v2 on the copy, each window, against its stored runs (T2)
 *   run --draft X   one draft, every window: results-X.json
 *       --pool 10   the pool's width (% of members), when not the spec's 20: results-X-pool10.json
 *   report          results.md from every results-*.json and check.json
 *
 * Only `load` opens the store. Everything is written under --dir.
 */

const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: 'string', default: join(homedir(), 'tm-longan') },
    draft: { type: 'string', multiple: true },
    pool: { type: 'string' },
  },
});
const dir = resolve(options.dir as string);
const say = (...xs: unknown[]) => process.stdout.write(`${xs.join(' ')}\n`);
const SELF_DIR = fileURLToPath(new URL('.', import.meta.url));

const commit = () => {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: SELF_DIR }).toString().trim();
  } catch {
    return null;
  }
};

const write = (name: string, value: unknown) =>
  writeFile(join(dir, name), `${JSON.stringify(value, null, 1)}\n`);
const read = async <T>(name: string): Promise<T> =>
  JSON.parse(await readFile(join(dir, name), 'utf8')) as T;
const pct = (x: number | null, d = 2) => (x === null ? 'n/a' : `${x.toFixed(d)}%`);
const fx = (x: number | null, d = 2) => (x === null ? 'n/a' : x.toFixed(d));

interface CheckRow {
  year: number;
  run: string;
  stored: { netReturnPct: number; maxDrawdownPct: number; trades: number };
  copy: { netReturnPct: number; maxDrawdownPct: number; trades: number };
  t2: ReturnType<typeof withinT2>;
}

async function check(s: StudyData) {
  const rows: CheckRow[] = [];
  for (const w of WINDOWS) {
    const stored = S00511_RUNS.find((r) => r.year === w.year);
    if (!stored) continue;
    const r = runS00511(s, w.from, w.to);
    const copy = {
      netReturnPct: Number(r.metrics.netReturnPct),
      maxDrawdownPct: Number(r.metrics.maxDrawdownPct),
      trades: r.metrics.closedCycles,
    };
    const want = {
      netReturnPct: stored.netReturnPct,
      maxDrawdownPct: stored.maxDrawdownPct,
      trades: stored.trades,
    };
    const row = { year: w.year, run: stored.run, stored: want, copy, t2: withinT2(copy, want) };
    rows.push(row);
    say(JSON.stringify(row));
  }
  await write('check.json', { commit: commit(), at: new Date().toISOString(), rows });
  say(rows.every((r) => r.t2.pass) ? 'CHASSIS PASS (T2)' : 'CHASSIS FAIL');
}

interface WindowResult {
  year: number;
  from: string;
  to: string;
  figures: RunFigures;
  agreement: Agreement;
  spy: { returnPct: number; maxDrawdownPct: number };
  trades: RealTrade[];
}

const suffix = (pool: number) => (pool === POOL_PERCENT ? '' : `-pool${pool}`);

async function runDrafts(s: StudyData, ids: readonly string[], pool: number) {
  const gate = regimeGate(s);
  const spy = s.data.series.get(dailyKey(SPY_ID)) ?? [];
  for (const id of ids) {
    const draft = DRAFTS.find((d) => d.id === id);
    if (!draft) throw new Error(`No draft ${id}`);
    const windows: WindowResult[] = [];
    for (const w of WINDOWS) {
      const started = Date.now();
      const run = runDraft(s, draft, w.from, w.to, gate, pool);
      const trades = realTrades(run, (m) => s.universe.instruments.get(m)?.symbol ?? m);
      const out: WindowResult = {
        year: w.year,
        from: w.from,
        to: w.to,
        figures: figures(run.result, trades),
        agreement: agreement(run),
        spy: spyWindow(spy, w.from, w.to),
        trades,
      };
      windows.push(out);
      say(
        id,
        w.year,
        `${((Date.now() - started) / 1000).toFixed(0)}s`,
        JSON.stringify({ ...out.figures, avgTradePnl: undefined, warnings: undefined }),
        JSON.stringify({ ...out.agreement, differ: out.agreement.differ.length }),
      );
    }
    await write(`results-${id}${suffix(pool)}.json`, {
      draft,
      pool,
      rules: RULES,
      commit: commit(),
      windows,
    });
  }
}

interface DraftFile {
  draft: (typeof DRAFTS)[number];
  commit: string | null;
  windows: WindowResult[];
}

async function report() {
  const lines: string[] = ['# Longan/Brooks v2, Track A: results', ''];
  try {
    const c = await read<{ commit: string; rows: CheckRow[] }>('check.json');
    lines.push('## Chassis check: S00511 v2 on the copy against its stored runs (T2)', '');
    lines.push(
      '| Year | Net return stored / copy | Max drawdown stored / copy | Trades stored / copy | T2 |',
    );
    lines.push('|---|---|---|---|---|');
    for (const r of c.rows)
      lines.push(
        `| ${r.year} | ${pct(r.stored.netReturnPct)} / ${pct(r.copy.netReturnPct)} | ${pct(r.stored.maxDrawdownPct)} / ${pct(r.copy.maxDrawdownPct)} | ${r.stored.trades} / ${r.copy.trades} | ${
          r.t2.pass
            ? 'pass'
            : `FAIL (${Object.entries(r.t2)
                .filter(([k, v]) => k !== 'pass' && !v)
                .map(([k]) => k)
                .join(', ')})`
        } |`,
      );
    lines.push('');
  } catch {
    lines.push('No chassis check yet.', '');
  }
  const grades: string[] = [];
  for (const [d, pool] of DRAFTS.flatMap((x) => [POOL_PERCENT, 10].map((p) => [x, p] as const))) {
    let f: DraftFile;
    try {
      f = await read<DraftFile>(`results-${d.id}${suffix(pool)}.json`);
    } catch {
      continue;
    }
    const name = `${d.id}${pool === POOL_PERCENT ? '' : ` (top ${pool}%)`}`;
    const w = f.windows;
    const chained = chain(w.map((x) => x.figures.netReturnPct));
    const spyChained = chain(w.map((x) => x.spy.returnPct));
    const worstDd = Math.max(...w.map((x) => x.figures.maxDrawdownPct));
    const spyWorstDd = Math.max(...w.map((x) => x.spy.maxDrawdownPct));
    const closed = w.flatMap((x) => x.trades.filter((t) => !t.open));
    // Average trade as a return on its entry value: percentages only, no prices or amounts (N964).
    const avgPnl = closed.length
      ? (100 * closed.reduce((a, t) => a + t.netPnl / (t.quantity * t.entryPrice), 0)) /
        closed.length
      : null;
    const rs = closed.map((t) => t.r).filter((r): r is number => r !== null);
    const passReturn = chained > spyChained;
    const passDd = worstDd <= spyWorstDd;
    const passAvg = avgPnl !== null && avgPnl > 0;
    grades.push(
      `| ${name} | ${d.label}, top ${pool}% | ${pct(chained)} vs ${pct(spyChained)} ${passReturn ? '✓' : '✗'} | ${pct(worstDd)} vs ${pct(spyWorstDd)} ${passDd ? '✓' : '✗'} | ${pct(avgPnl)} ${passAvg ? '✓' : '✗'} | ${closed.length} | ${pct(closed.length ? (100 * closed.filter((t) => t.netPnl > 0).length) / closed.length : null, 1)} | ${fx(rs.length ? rs.reduce((a, x) => a + x, 0) / rs.length : null)} | ${fx(
        rs.reduce((a, x) => a + x, 0),
        1,
      )} | ${passReturn && passDd && passAvg ? 'PASS' : 'fail'} |`,
    );
    lines.push(`## ${name}: ${d.label}, top ${pool}% ($${d.capital.toLocaleString('en-US')})`, '');
    lines.push(
      '| Year | Net return | SPY | Max DD | SPY DD | Trades | Win rate | Avg R | Total R | Engine = shadow | Shadow trades not taken | 5% collar cancels |',
    );
    lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const x of w) {
      const g = x.figures;
      const a = x.agreement;
      lines.push(
        `| ${x.year} | ${pct(g.netReturnPct)} | ${pct(x.spy.returnPct)} | ${pct(g.maxDrawdownPct)} | ${pct(x.spy.maxDrawdownPct)} | ${g.trades} | ${pct(g.winRatePct, 1)} | ${fx(g.avgR)} | ${fx(g.totalR, 1)} | ${a.matched} of ${a.matched + a.differ.length} | ${a.notTaken} of ${a.shadowTrades} | ${a.collarCancels} |`,
      );
    }
    lines.push('');
  }
  lines.splice(
    2,
    0,
    '## Grades (chained 2022 to 2026)',
    '',
    '| Draft | Rules | Return vs SPY | Worst-year DD vs SPY | Avg trade | Trades | Win rate | Avg R | Total R | Grade |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...grades,
    '',
  );
  await writeFile(join(dir, 'results.md'), `${lines.join('\n')}\n`);
  say(lines.join('\n'));
}

const command = positionals[0];
if (command === 'load') {
  say(JSON.stringify(await loadFromStore(dir, commit()), null, 1));
} else if (command === 'check') {
  await check(await readSnapshot(dir));
} else if (command === 'run') {
  const ids = (options.draft as string[] | undefined) ?? DRAFTS.map((d) => d.id);
  const pool = options.pool === undefined ? POOL_PERCENT : Number(options.pool);
  if (!(pool > 0 && pool <= 100)) throw new Error(`--pool ${options.pool} is not a percent`);
  await runDrafts(await readSnapshot(dir), ids, pool);
} else if (command === 'report') {
  await report();
} else {
  say('Usage: longan load|check|run [--draft A1 ...]|report [--dir ~/tm-longan]');
  process.exit(2);
}
