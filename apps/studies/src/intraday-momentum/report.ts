import { type A1Figures, type A1Result } from './a1';
import { type A2Figures, type A2Result } from './a2';
import { COSTS, DEFINITIONS, WINDOWS } from './definitions';
import { type Calibration, type PlantLine } from './plant';

/** The study's report: percentages, basis points, counts and t only (no prices, N964). */

const f = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : 'n/a');
const costHead = COSTS.map((c) => `${DEFINITIONS.costsBps[c]} bp`).join(' | ');

function a1Table(r: A1Result): string[] {
  const line = (label: string, x: A1Figures) =>
    `| ${label} | ${x.days} | ${x.flat} | ${COSTS.map((c) => `${f(x.meanBps[c])} (t ${f(x.t[c], 1)})`).join(' | ')} | ${f(x.totalPct.middle, 1)}% / ${f(x.maxDrawdownPct.middle, 1)}% | ${f(x.hitPct, 1)}% | ${f(x.slope.beta, 3)} (t ${f(x.slope.t, 1)}) | ${f(x.closeGapBps, 2)} |`;
  return [
    `| Window | Days | Flat | Mean bps a day at ${costHead} | Total / worst fall (1 bp) | Hit | Slope | Close gap bps |`,
    `|---|---|---|${COSTS.map(() => '---').join('|')}|---|---|---|---|`,
    ...WINDOWS.map((w) => line(w, r.windows[w])),
    line('W1 + W2', r.pooled),
  ];
}

function a2Table(rows: [string, Record<(typeof COSTS)[number], A2Figures>][]): string[] {
  return [
    '| Window | Cost a side | Days | Traded | Annual | Vol | Sharpe | Worst fall | Hit | Entries a day | Mean bps (t) |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.flatMap(([w, by]) =>
      COSTS.map((c) => {
        const x = by[c];
        return `| ${w} | ${DEFINITIONS.costsBps[c]} bp | ${x.days} | ${x.tradedDays} | ${f(x.annualPct, 1)}% | ${f(x.volPct, 1)}% | ${f(x.sharpe)} | ${f(x.maxDrawdownPct, 1)}% | ${f(x.hitPct, 1)}% | ${f(x.entriesPerDay)} | ${f(x.meanBps)} (${f(x.t, 1)}) |`;
      }),
    ),
  ];
}

export function renderReport(
  plant: { lines: PlantLine[]; calibrations: Calibration[]; passes: boolean },
  results: { a1: A1Result[]; a2: A2Result; noMinutes: Record<string, number> },
  stamp: Record<string, unknown>,
): string {
  const out: string[] = [
    '# Intraday momentum study: A1 and A2 on 2016-2024',
    '',
    `Rules frozen in ${DEFINITIONS.list}. Study ${DEFINITIONS.version}. 2025 onward sealed, never read.`,
    '',
    '```',
    JSON.stringify(stamp, null, 2),
    '```',
    '',
    '## Known answers (run before the real runs)',
    '',
    '| Rule | Copy | Mean bps at 1 bp | Control 95th | Found |',
    '|---|---|---|---|---|',
    ...plant.lines.map(
      (l) =>
        `| ${l.rule} | ${l.copy} | ${f(l.meanBps)} | ${f(l.p95Bps)} | ${l.found ? 'yes' : 'no'} |`,
    ),
    '',
    ...plant.calibrations.map(
      (c) =>
        `Calibration, ${c.rule}: ${c.above} of ${c.copies} no-effect copies above the control's 95th (at most ${DEFINITIONS.plant.calibration.maxAbove} allowed): ${c.pass ? 'pass' : 'FAIL'}.`,
    ),
    '',
    `Known answers: ${plant.passes ? 'pass' : 'FAIL'}.`,
    '',
    `Window days without minutes: ${Object.entries(results.noMinutes)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ')}.`,
    '',
    '## A1, late-day momentum',
    '',
  ];
  for (const r of results.a1) {
    out.push(
      `### ${r.name} (signal ${r.signal}, trade ${r.trade})`,
      '',
      ...a1Table(r),
      '',
      `Sign shuffle (${r.control.shuffles}): centre ${f(r.control.centreBps)} bps, 95th ${f(r.control.p95Bps)} bps. Skipped: ${JSON.stringify(r.skipped)}.`,
      '',
      r.verdict
        ? `**Verdict: ${r.verdict.holds ? 'holds' : 'does not hold'}**${r.verdict.reasons.length ? ` (${r.verdict.reasons.join('; ')})` : ''}.`
        : 'Description line only, no verdict of its own (list 2.3).',
      '',
    );
  }
  const a2 = results.a2;
  out.push(
    `## A2, "Beat the Market" on ${a2.symbol} at 1x (a replication)`,
    '',
    ...a2Table([
      ...WINDOWS.map((w) => [w, a2.windows[w]] as [string, typeof a2.pooled]),
      ['W1 + W2', a2.pooled],
    ]),
    '',
    `Control (schedules moved among days of the same year, VIX third and length, ${a2.control.shuffles}): centre ${f(a2.control.centreBps)} bps, 95th ${f(a2.control.p95Bps)} bps. Skipped: ${JSON.stringify(a2.skipped)}.`,
    '',
    `**Reproduces on our data: ${a2.reproduces.yes ? 'yes' : 'no'}**${a2.reproduces.reasons.length ? ` (${a2.reproduces.reasons.join('; ')})` : ''}.`,
    '',
    `### The 4x vol-target line (description only; mean leverage ${f(a2.levered.meanLeverage)})`,
    '',
    ...a2Table(WINDOWS.map((w) => [w, a2.levered.windows[w]])),
    '',
  );
  return out.join('\n');
}
