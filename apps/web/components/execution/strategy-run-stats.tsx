import type { BacktestMetrics } from '@tm/backtest';
import { shownDecimal, shownPct } from '@tm/domain';
import { Card } from '@tm/ui';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Signed } from '@/components/signed';
import { formatDay, formatPct, formatSignedMoney } from '@/lib/backtest-text';
import type { StrategyRunStats } from '@/lib/strategy-run-stats';

const signed = (v: string | null) =>
  v === null ? '—' : <Signed value={v}>{formatSignedMoney(v)}</Signed>;

/**
 * A strategy's run statistics on its execution page (N615): cycles, win rate,
 * realised net P/L and the averages, over every run's live cycles.
 */
/** The latest completed back test of the version a run trades (N780). */
export interface RunBacktest {
  runId: string;
  versionNo: number;
  finishedAt: string | null;
  metrics: BacktestMetrics;
}

/**
 * N780 (spec Dec 18 P1-1): the live figures beside the latest completed back
 * test of the version the strategy runs, the ones both measure the same way.
 */
export function liveBesideBacktest(s: StrategyRunStats, bt: RunBacktest) {
  const m = bt.metrics;
  const backtestNet = (Number(m.finalEquity) - Number(m.initialCapital)).toFixed(2);
  return [
    {
      label: 'Completed cycles',
      live: s.completed.toLocaleString('en-US'),
      backtest: m.closedCycles.toLocaleString('en-US'),
    },
    { label: 'Win rate', live: formatPct(s.winRatePct), backtest: formatPct(m.winRatePct) },
    {
      label: 'Profit factor',
      live: shownDecimal(s.profitFactor),
      backtest: shownDecimal(m.profitFactor),
    },
    { label: 'Net P/L', live: formatSignedMoney(s.net), backtest: formatSignedMoney(backtestNet) },
  ];
}

export function StrategyRunStatsCard({
  stats: s,
  backtest,
  strategyId,
}: {
  stats: StrategyRunStats;
  backtest?: RunBacktest | null | undefined;
  strategyId?: string | undefined;
}) {
  const figures: [string, ReactNode][] = [
    ['Cycles', s.cycles.toLocaleString('en-US')],
    ['Completed', s.completed.toLocaleString('en-US')],
    ['Running', s.open.toLocaleString('en-US')],
    [
      'Win rate',
      s.winRatePct === null ? '—' : `${shownPct(s.winRatePct)}% (${s.wins} of ${s.completed})`,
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
      {backtest && (
        <div className="mt-4" data-testid="live-beside-backtest">
          <h3 className="text-sm font-medium">
            Beside the back test of version {backtest.versionNo}
            {backtest.finishedAt && (
              <span className="font-normal text-ink-muted">
                {' '}
                · run {formatDay(backtest.finishedAt.slice(0, 10))}
              </span>
            )}
          </h3>
          <table className="mt-1 text-sm tabular-nums">
            <thead>
              <tr className="text-ink-muted">
                <th className="pr-6 text-left font-normal" scope="col">
                  <span className="sr-only">Figure</span>
                </th>
                <th className="pr-6 text-right font-normal" scope="col">
                  Live
                </th>
                <th className="text-right font-normal" scope="col">
                  Back test
                </th>
              </tr>
            </thead>
            <tbody>
              {liveBesideBacktest(s, backtest).map((r) => (
                <tr key={r.label}>
                  <th className="pr-6 text-left font-normal text-ink-muted" scope="row">
                    {r.label}
                  </th>
                  <td className="pr-6 text-right">{r.live}</td>
                  <td className="text-right">{r.backtest}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {strategyId && (
            <Link
              className="text-xs text-accent underline"
              href={`/strategy-lab/${strategyId}?run=${backtest.runId}`}
            >
              Open that back test
            </Link>
          )}
        </div>
      )}
      <p className="mt-2 text-xs text-ink-muted">
        Over every run&apos;s cycles. Net P/L is after every fee; win rate and averages count
        completed cycles only.
        {s.machineCycles > 0 &&
          ` ${s.machineCycles.toLocaleString('en-US')} state machine ${s.machineCycles === 1 ? 'cycle is' : 'cycles are'} left out of the counts (see its States in Strategy Lab).`}
      </p>
    </Card>
  );
}
