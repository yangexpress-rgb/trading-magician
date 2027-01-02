import { RULE2_TRIGGER, S00553_OUT_OF_SAMPLE_NOTE } from './definitions';
import type { Line, StudyResult } from './study';

const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(2)}%` : '—');
const num = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : '—');

function table(lines: Line[]) {
  const years = (lines[0]?.yearly ?? []).map(([y]) => y);
  const head = `| Line | ${years.join(' | ')} | Total | Yearly | Worst drawdown | Return ÷ drawdown | Invested | Cash |`;
  const rule = `|${' --- |'.repeat(years.length + 8)}`;
  const rows = lines.map((l) => {
    const by = new Map(l.yearly);
    return `| ${l.label} | ${years.map((y) => pct(by.get(y) ?? Number.NaN)).join(' | ')} | ${pct(l.total)} | ${pct(l.compound)} | ${pct(l.drawdown.depth)} | ${num(l.perDrawdown)} | ${pct(l.invested)} | ${pct(l.cash)} |`;
  });
  return [head, rule, ...rows].join('\n');
}

/** The study's report: percentages, ratios and dates only. */
export function renderReport(r: StudyResult): string {
  const main = r.lines.filter((l) => !l.side);
  const side = r.lines.filter((l) => l.side);
  const dd = r.lines
    .map(
      (l) =>
        `| ${l.label} | ${pct(l.drawdown.depth)} | ${l.drawdown.peak} | ${l.drawdown.trough} | ${l.drawdown.recovered ?? 'not recovered by 2024-12-31'} |`,
    )
    .join('\n');
  const corr = r.correlations
    .map((c) => `| ${c.pair} | ${num(c.all)} | ${num(c.worstQqqMonths)} |`)
    .join('\n');
  const shares = r.drawdownShares
    .map(
      (s) =>
        `| Split ${s.split} | ${pct(s.shares.S00402)} | ${pct(s.shares.S00553)} | ${pct(s.shares.S00548)} |`,
    )
    .join('\n');
  return [
    '## Main lines (rule 1, separate sleeves, cash at 0%, 5 bps)',
    table(main),
    '',
    S00553_OUT_OF_SAMPLE_NOTE,
    '',
    '## Side lines (labelled, not the verdict)',
    table(side),
    '',
    '## Worst drawdowns (daily closes)',
    '| Line | Depth | Peak | Bottom | Recovered |',
    '| --- | --- | --- | --- | --- |',
    dd,
    '',
    "## Monthly correlation (108 months; and over QQQ's worst 12 months)",
    "| Pair | All months | QQQ's worst 12 months |",
    '| --- | --- | --- |',
    corr,
    '',
    `QQQ's worst 12 months: ${r.worstQqqMonths.join(', ')}.`,
    '',
    "## Who carried each split's worst drawdown (share of the loss, peak to bottom)",
    '| Split | S00402 | S00553 | S00548 |',
    '| --- | --- | --- | --- |',
    shares,
    '',
    '## Rule 2',
    `Trigger (fixed before the run): ${RULE2_TRIGGER}`,
    `Outcome: ${r.rule2.reason}`,
    '',
    '## Checks',
    ...r.checks.map((c) => `- ${c}`),
    `- First day invested: S00402 ${r.firstInvested.S00402 ?? 'never'}, S00553 ${r.firstInvested.S00553 ?? 'never'}, S00548 ${r.firstInvested.S00548 ?? 'never'}.`,
  ].join('\n');
}
