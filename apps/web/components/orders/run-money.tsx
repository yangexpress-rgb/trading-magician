import type { RuntimeSummaryDto } from '@tm/contracts';
import type { ReactNode } from 'react';
import { formatMoney, formatPct } from '@/lib/backtest-text';
import { signTone } from '@/lib/sign-tone';

/**
 * A run's money on its card (N543): the same Initial capital, Holdings, Cash,
 * Current equity and Gain % as the Strategies list and Performance › Results,
 * each label right above its figure, in two rows (N544). Gain % says it is this
 * run's, beside the all-runs Realized P/L of the cycle counts (N751).
 */
export function RunMoney({ run }: { run: RuntimeSummaryDto }) {
  const cells: [string, ReactNode][] = [
    ['Initial capital', formatMoney(run.startingCapital)],
    ['Holdings', formatMoney(run.holdingsValue)],
    ['Cash', formatMoney(run.cash)],
    ['Current equity', formatMoney(run.equity)],
    [
      'Gain % (this run)',
      run.gainPct === null ? (
        <span className="text-ink-muted">—</span>
      ) : (
        <span className={signTone(run.gainPct)}>{formatPct(run.gainPct, true)}</span>
      ),
    ],
  ];
  return (
    <dl className="mt-2 grid grid-cols-3 gap-x-3 gap-y-1.5">
      {cells.map(([k, v]) => (
        <div key={k} className="min-w-0">
          <dt className="text-xs leading-tight text-ink-muted">{k}</dt>
          <dd className="text-sm leading-tight font-medium whitespace-nowrap tabular-nums">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
