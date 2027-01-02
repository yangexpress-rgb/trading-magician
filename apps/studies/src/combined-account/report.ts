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
    ...(r.rule2.runs
      ? [
          '',
          "Approximate: replayed day by day from each run's exposure and return on invested money, not from its trades. S00402 and S00553 share one cash pool (first come keeps it, S00553 first on the same day, no margin); S00548 keeps its own slice; yearly rebalance at 5 bps, cash at 0%.",
          '',
          table(r.rule2.lines),
          '',
          '| Split | Year | Strategy | Orders refused or cut | Dollars refused (share of account, summed) |',
          '| --- | --- | --- | --- | --- |',
          ...r.rule2.refusals.flatMap((x) =>
            x.refusals.length
              ? x.refusals.map(
                  (f) =>
                    `| ${x.split} | ${f.year} | ${f.strategy} | ${f.orders} | ${pct(f.share)} |`,
                )
              : [`| ${x.split} | all | both | 0 | 0.00% |`],
          ),
          '',
          ...r.rule2.refusals.map(
            (x) =>
              `Split ${x.split}: orders asking for money: S00553 ${x.orders.S00553}, S00402 ${x.orders.S00402}; refused or cut: S00553 ${x.refusals.filter((f) => f.strategy === 'S00553').reduce((a, f) => a + f.orders, 0)}, S00402 ${x.refusals.filter((f) => f.strategy === 'S00402').reduce((a, f) => a + f.orders, 0)}.`,
          ),
          '',
          '| Line | Depth | Peak | Bottom | Recovered |',
          '| --- | --- | --- | --- | --- |',
          ...r.rule2.lines.map(
            (l) =>
              `| ${l.label} | ${pct(l.drawdown.depth)} | ${l.drawdown.peak} | ${l.drawdown.trough} | ${l.drawdown.recovered ?? 'not recovered by 2024-12-31'} |`,
          ),
        ]
      : []),
    '',
    '## Checks',
    ...r.checks.map((c) => `- ${c}`),
    `- First day invested: S00402 ${r.firstInvested.S00402 ?? 'never'}, S00553 ${r.firstInvested.S00553 ?? 'never'}, S00548 ${r.firstInvested.S00548 ?? 'never'}.`,
  ].join('\n');
}
