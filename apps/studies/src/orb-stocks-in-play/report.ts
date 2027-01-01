import { COSTS, ORB, WINDOWS, type CostName } from './definitions';
import type { HandCheck } from './handcheck';
import type { Calibration, PlantLine } from './plant';
import type { Outcome, SeriesStats } from './portfolio';
import type { Results } from './study';

/** report.md: percentages, counts and t only (N964). */

const f = (x: number | null | undefined, d = 2) =>
  x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : x.toFixed(d);
const pct = (x: number | null | undefined, d = 1) =>
  x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : `${(x * 100).toFixed(d)}%`;
const costLabel: Record<CostName, string> = {
  verdict: `${ORB.costsBps.verdict} bps (verdict)`,
  low: `${ORB.costsBps.low} bps`,
  high: `${ORB.costsBps.high} bps`,
  paperCommission: `$${ORB.paper.commissionPerShare} a share`,
};

const statsRow = (label: string, s: SeriesStats) =>
  `| ${label} | ${f(s.meanBps)} | ${f(s.t)} | ${f(s.sharpe)} | ${pct(s.annual)} | ${pct(s.worstFall)} | ${pct(s.bestFiveShare, 0)} |`;

function outcomeTables(o: Outcome): string[] {
  const out = [
    "| Line | Mean bps a day | t | Sharpe | A year | Worst fall | Best 5 days' share |",
    '|---|---|---|---|---|---|---|',
  ];
  for (const part of [...WINDOWS, 'pooled'] as const) {
    const p = part === 'pooled' ? o.pooled : o.windows[part];
    for (const c of COSTS) out.push(statsRow(`${part}, ${costLabel[c]}`, p.costs[c]));
    out.push(statsRow(`${part}, paper's sizing (description)`, p.paper));
  }
  out.push(
    '',
    '| Part | Trades | Days traded | Stopped out | Entry and stop in one minute | Long: trades, mean bps | Short: trades, mean bps |',
    '|---|---|---|---|---|---|---|',
  );
  for (const part of [...WINDOWS, 'pooled'] as const) {
    const t = (part === 'pooled' ? o.pooled : o.windows[part]).trades;
    out.push(
      `| ${part} | ${t.trades} | ${t.daysTraded} | ${pct(t.stoppedShare)} | ${pct(t.sameMinuteShare)} | ${t.long.trades}, ${f(t.long.meanBps)} | ${t.short.trades}, ${f(t.short.meanBps)} |`,
    );
  }
  out.push(
    '',
    '| Year | Trades | Mean bps a day | t | A year | Worst fall |',
    '|---|---|---|---|---|---|',
  );
  for (const y of o.years)
    out.push(
      `| ${y.year} | ${y.trades} | ${f(y.stats.meanBps)} | ${f(y.stats.t)} | ${pct(y.stats.annual)} | ${pct(y.stats.worstFall)} |`,
    );
  return out;
}

export function renderReport(
  plant: { passes: boolean; lines: PlantLine[]; calibration: Calibration },
  hand: HandCheck,
  r: Results,
  stamp: { [k: string]: unknown },
): string {
  const v = r.verdict;
  const over = r.coverage.filter((c) => c.over);
  return [
    `# E1. Opening-range breakout on stocks in play: result`,
    '',
    `Rules: ${ORB.note}. Study ${ORB.version}, commit ${String(stamp.commit)}, store version ${String(stamp.storeVersion)}. One try.`,
    '',
    '## Coverage (before any result)',
    '',
    over.length
      ? `More than ${pct(ORB.coverageMaxMissing, 0)} of member-days are missing in ${over.map((c) => c.year).join(', ')}.`
      : `No year misses more than ${pct(ORB.coverageMaxMissing, 0)} of its member-days.`,
    '',
    '| Year | Member-days | Missing | Share | By reason |',
    '|---|---|---|---|---|',
    ...r.coverage.map(
      (c) =>
        `| ${c.year} | ${c.memberDays} | ${c.missing} | ${pct(c.share, 2)} | ${
          Object.entries(c.byWhy)
            .map(([k, n]) => `${k} ${n}`)
            .join(', ') || 'none'
        } |`,
    ),
    '',
    '## What each filter drops',
    '',
    '| Year | Member-days | No record | Open $5 or less | Volume under 1M | ATR $0.50 or less | Short history | Pass all | Doji | In play |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...r.drops.map(
      (d) =>
        `| ${d.year} | ${d.memberDays} | ${d.noRecord} | ${d.failOpen} | ${d.failAvgVolume} | ${d.failAtr} | ${d.failHistory} | ${d.pass} | ${d.doji} | ${d.inPlay} |`,
    ),
    '',
    '## Checks',
    '',
    `- Known answer: ${plant.passes ? 'pass' : 'FAIL'}. ${plant.lines.map((l) => `${l.copy}: ${f(l.grossBps)} bps a trade over ${l.trades} trades (${l.found ? 'found' : 'not found'})`).join('; ')}. Calibration: ${plant.calibration.above} of ${plant.calibration.copies} nothing-planted copies above the side-flip control's 95th.`,
    `- Independent recomputation: ${hand.agree} of ${hand.samples} sampled member-days agree; the ${hand.drawn.length} drawn at random: ${hand.drawn.filter((d) => d.agrees).length} agree.`,
    '',
    '## Verdict',
    '',
    `**${v.label}.** Cautious reading, ${ORB.costsBps.verdict} bps a side, pooled 2016-2024: ${f(v.pooledBps)} bps a day.`,
    '',
    `- Above 0: ${v.positive ? 'yes' : 'no'}.`,
    `- Above the side-flip control's 95th (${f(r.flip.p95Bps)} bps, centre ${f(r.flip.centreBps)}, ${r.flip.draws} draws): ${v.aboveFlip ? 'yes' : 'no'}.`,
    `- Above the random-20-names control's 95th (${f(r.random.p95Bps)} bps, centre ${f(r.random.centreBps)}, ${r.random.draws} draws): ${v.aboveRandom ? 'yes' : 'no'}.`,
    `- Same sign in W1 and W2: ${v.sameSignWindows ? 'yes' : 'no'}.`,
    `- The other reading of a stop in the entry minute: ${f(v.otherBps)} bps a day${Math.sign(v.otherBps) === Math.sign(v.pooledBps) ? ', the same sign' : ', the other sign'}.`,
    '',
    '## Cautious reading (verdict)',
    '',
    ...outcomeTables(r.cautious),
    '',
    '## Other reading (stop checked from the next minute)',
    '',
    ...outcomeTables(r.other),
    '',
  ].join('\n');
}
