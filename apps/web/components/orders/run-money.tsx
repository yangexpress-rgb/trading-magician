import type { ReactNode } from 'react';
import type { RuntimeSummaryDto } from '@tm/contracts';
import { formatMoney, formatPct } from '@/lib/backtest-text';
import { signTone } from '@/lib/sign-tone';

/**
 * A run's money on its card (N543): the same Initial capital, Holdings, Cash,
 * Current equity and Gain % as the Strategies list and Performance › Results.
 */
export function RunMoney({ run }: { run: RuntimeSummaryDto }) {
  const rows: [string, ReactNode][] = [
    ['Initial capital', formatMoney(run.startingCapital)],
    ['Holdings', formatMoney(run.holdingsValue)],
    ['Cash', formatMoney(run.cash)],
    ['Current equity', formatMoney(run.equity)],
    [
      'Gain %',
      run.gainPct === null ? (
        <span className="text-ink-muted">—</span>
      ) : (
        <span className={signTone(run.gainPct)}>{formatPct(run.gainPct, true)}</span>
      ),
    ],
  ];
  return (
    <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 text-xs">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-ink-muted">{k}</dt>
          <dd className="text-right tabular-nums">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
