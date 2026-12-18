import { shownDecimal } from '@tm/domain';
import { Card } from '@tm/ui';
import type { ReactNode } from 'react';
import { Signed } from '@/components/signed';
import { formatPct, formatSignedMoney } from '@/lib/backtest-text';
import type { StrategyRunStats } from '@/lib/strategy-run-stats';

const signed = (v: string | null) =>
  v === null ? '—' : <Signed value={v}>{formatSignedMoney(v)}</Signed>;

/**
 * A strategy's run statistics on its execution page (N615): cycles, win rate,
 * realised net P/L and the averages, over every run's live cycles.
 */
export function StrategyRunStatsCard({ stats: s }: { stats: StrategyRunStats }) {
  const figures: [string, ReactNode][] = [
    ['Cycles', s.cycles.toLocaleString('en-US')],
    ['Completed', s.completed.toLocaleString('en-US')],
    ['Running', s.open.toLocaleString('en-US')],
    [
      'Win rate',
      s.winRatePct === null ? '—' : `${shownDecimal(s.winRatePct)}% (${s.wins} of ${s.completed})`,
    ],
    ['Wins / losses', `${s.wins} / ${s.losses}`],
    ['Net P/L (realised)', signed(s.net)],
    ['Average net P/L', signed(s.averageNet)],
    ['Average win', signed(s.averageWin)],
    ['Average loss', signed(s.averageLoss)],
    [
      'Average return',
      s.averageReturnPct === null ? (
        '—'
      ) : (
        <Signed value={s.averageReturnPct}>{formatPct(s.averageReturnPct, true)}</Signed>
      ),
    ],
    ['Best cycle', signed(s.best)],
    ['Worst cycle', signed(s.worst)],
    ['Profit factor', shownDecimal(s.profitFactor)],
    [
      'Average held',
      s.averageDaysHeld === null ? '—' : `${shownDecimal(s.averageDaysHeld)} trading days`,
    ],
  ];
  return (
    <Card aria-labelledby="run-stats-heading" className="mb-6">
      <h2 id="run-stats-heading" className="section-title">
        Results
      </h2>
      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-4 lg:grid-cols-7">
        {figures.map(([term, value]) => (
          <div key={term}>
            <dt className="text-ink-muted">{term}</dt>
            <dd className="font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-xs text-ink-muted">
        Over every run&apos;s cycles. Net P/L is after every fee; win rate and averages count
        completed cycles only.
        {s.machineCycles > 0 &&
          ` ${s.machineCycles.toLocaleString('en-US')} state machine ${s.machineCycles === 1 ? 'cycle is' : 'cycles are'} left out of the counts (see its States in Strategy Lab).`}
      </p>
    </Card>
  );
}
