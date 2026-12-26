import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  planSeries,
  runWorkPackage,
  WORK_PACKAGE_VERSION,
  type BacktestInputs,
  type BacktestResult,
} from '@tm/backtest';
import { parseDefinition, referencedInstruments, type StrategyDefinition } from '@tm/domain';
import { copiedBars, listedAs, membersOf, readCopy, type Side } from './copy';
import {
  changesCsv,
  changesOf,
  dropOf,
  partHash,
  statsOf,
  takingEverySignal,
  tradesCsv,
  tradesOf,
  type Trade,
  type TradeChange,
} from './compare';

/**
 * What the corrected member prices change in back tests of index strategies (N880), on files alone:
 *
 *   member-prices --copy DIR --runs runs.json --out DIR [--only NAME]
 *
 * `runs.json` names each run: its strategy's definition file, days, capital and, where the app has
 * the run, the hashes of its stored fills and equity. A run whose "before" side does not give those
 * hashes is reported and its comparison is not to be used.
 */

interface RunSpec {
  name: string;
  /** The definition's file, beside runs.json. */
  definition: string;
  from: string;
  to: string;
  capital: string;
  /** The bars it trades on: daily, or 5-minute for a strategy on single stocks. */
  interval?: '1d' | '5m';
  /** Every buy at the strategy's largest order, and no limit that skips a signal. */
  everySignal?: boolean;
  stored?: { id: string; fills: string; equity: string };
}

const { values } = parseArgs({
  options: {
    copy: { type: 'string' },
    runs: { type: 'string' },
    out: { type: 'string' },
    only: { type: 'string' },
  },
});
const need = (name: 'copy' | 'runs' | 'out') => {
  const v = values[name];
  if (!v) throw new Error(`--${name} is needed`);
  return resolve(v);
};

const inputsOf = (r: RunSpec): BacktestInputs => ({
  from: r.from,
  to: r.to,
  interval: r.interval ?? '1d',
  initialCapital: r.capital,
  adjustment: 'split_and_dividend',
  slippageBps: '5',
  commissionPerShare: '0',
  commissionMin: '0',
  maxVolumePct: '10',
  borrowRatePct: '1',
});

async function main() {
  const dir = need('copy');
  const file = need('runs');
  const outDir = need('out');
  const copy = await readCopy(dir);
  const symbols = new Map(copy.instruments.map((i) => [i.id, i.symbol]));
  const specs = (JSON.parse(await readFile(file, 'utf8')) as RunSpec[]).filter(
    (r) => !values.only || r.name === values.only,
  );
  if (!specs.length) throw new Error('No such run');
  await mkdir(outDir, { recursive: true });

  const run = async (r: RunSpec, definition: StrategyDefinition, side: Side) => {
    const { trade } = definition;
    if (trade.kind === 'group' && trade.universe.type !== 'builtin')
      throw new Error(`${r.name} trades a group that is no stock index`);
    const group =
      trade.kind === 'group' && trade.universe.type === 'builtin' ? trade.universe.id : null;
    const inputs = inputsOf(r);
    const u = membersOf(copy, side, group, r, referencedInstruments(definition));
    const outcome = await runWorkPackage(
      {
        version: WORK_PACKAGE_VERSION,
        runId: `${r.name}-${side}`,
        inputs,
        definition,
        ...u,
        plans: planSeries(definition, inputs, u.members),
        universeWarnings: [],
        readWarnings: [],
      },
      { bars: copiedBars(dir, copy, side) },
    );
    if (outcome.status !== 'done') throw new Error(`${r.name} was ${outcome.status}`);
    return { result: outcome.result, group };
  };

  const changed: { name: string; changes: TradeChange[] }[] = [];
  const all: { name: string; side: Side; trades: Trade[] }[] = [];
  const report = [];
  for (const r of specs) {
    const saved = parseDefinition(
      JSON.parse(await readFile(join(file, '..', r.definition), 'utf8')) as unknown,
    );
    const definition = r.everySignal ? takingEverySignal(saved) : saved;
    const [before, after] = [await run(r, definition, 'before'), await run(r, definition, 'after')];
    const trades = (side: Side, x: { result: BacktestResult; group: string | null }) =>
      tradesOf(
        x.result,
        (id, day) => listedAs(copy[side], x.group, id, day) ?? symbols.get(id) ?? id,
      );
    const [b, a] = [trades('before', before), trades('after', after)];
    all.push(
      { name: r.name, side: 'before', trades: b },
      { name: r.name, side: 'after', trades: a },
    );
    const changes = changesOf(b, a);
    const hashes = (x: BacktestResult) => ({
      fills: partHash(x.fills),
      equity: partHash(x.equity),
      perTrade: statsOf(x.trades),
      aborted: x.trades.filter((t) => t.status === 'aborted').length,
      ...dropOf(x.equity),
    });
    const own = hashes(before.result);
    const line = {
      name: r.name,
      from: r.from,
      to: r.to,
      capital: r.capital,
      everySignal: r.everySignal ?? false,
      storeVersion: copy.storeVersion,
      stored: r.stored ?? null,
      sameAsStored: r.stored
        ? own.fills === r.stored.fills && own.equity === r.stored.equity
        : null,
      before: { ...own, metrics: before.result.metrics },
      after: { ...hashes(after.result), metrics: after.result.metrics },
      disappears: changes.filter((c) => c.change === 'disappears').length,
      appears: changes.filter((c) => c.change === 'appears').length,
      changes: changes.filter((c) => c.change === 'changes').length,
      leftOut: {
        before: before.result.warnings.map((w) => w.message),
        after: after.result.warnings.map((w) => w.message),
      },
    };
    report.push(line);
    changed.push({ name: r.name, changes });
    process.stdout.write(
      `${r.name} ${r.from} to ${r.to}: ${line.sameAsStored === null ? 'no stored run' : line.sameAsStored ? `before = stored run ${r.stored?.id ?? ''}` : 'BEFORE DIFFERS from the stored run'}; ` +
        `final equity ${before.result.metrics.finalEquity} to ${after.result.metrics.finalEquity}, ` +
        `trades ${b.length} to ${a.length}; ${line.disappears} disappear, ${line.appears} appear, ${line.changes} change\n`,
    );
  }
  const name = values.only ?? 'all';
  await writeFile(join(outDir, `${name}.json`), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(outDir, `${name}.csv`), changesCsv(changed));
  await writeFile(join(outDir, `${name}.trades.csv`), tradesCsv(all));
}

await main();
