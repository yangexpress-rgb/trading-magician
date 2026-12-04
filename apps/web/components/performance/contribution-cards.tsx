'use client';

import type { PerformanceSummaryDto } from '@tm/contracts';
import { Button, cx } from '@tm/ui';
import type { ReactNode } from 'react';
import { AccountLabel } from '@/components/accounts/account-label';
import { Signed } from '@/components/signed';
import { StrategyTypeTag } from '@/components/strategy/strategy-type';
import { formatMoney, formatPct, formatSignedMoney } from '@/lib/backtest-text';
import { SeeStates } from '@/components/orders/cycle-counts';
import { byChangeDesc } from '@/lib/contribution-view';

type Row = PerformanceSummaryDto['byStrategy'][number];

const dash = <span className="text-ink-muted">—</span>;

/**
 * "Contribution by strategy" as cards (N548): one card per row of the table,
 * laid out like the running-strategy cards on Execution › Strategies (N543,
 * N544): name, type and account on top, then every figure of the row with its
 * label right above it, three to a row. Sorted by Change, highest first.
 */
export function ContributionCards({
  rows,
  currentStrategyId,
  onOpen,
}: {
  rows: readonly Row[];
  /** The strategy this view is already narrowed to: its card opens nothing. */
  currentStrategyId: string | undefined;
  onOpen: (strategyId: string) => void;
}) {
  return (
    <ul aria-label="Contribution by strategy" className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {[...rows].sort(byChangeDesc).map((s) => {
        const label = `${s.strategyNumber ? `${s.strategyNumber} ` : ''}${s.strategyName}`;
        const opens = currentStrategyId !== s.strategyId;
        const cells: [string, ReactNode][] = [
          ['Initial equity', s.run ? formatMoney(s.run.initialEquity) : dash],
          ['Holdings', s.run ? formatMoney(s.run.holdingsValue) : dash],
          ['Cash', s.run ? formatMoney(s.run.cash) : dash],
          ['Equity', s.run ? formatMoney(s.run.equity) : dash],
          [
            'Change',
            s.run?.changePct == null ? (
              dash
            ) : (
              <Signed value={s.run.changePct}>{formatPct(s.run.changePct, true)}</Signed>
            ),
          ],
          [
            'Closed trades',
            s.machine ? <SeeStates strategyId={s.strategyId} short /> : s.closedTrades,
          ],
          [
            'Today',
            <>
              <Signed value={s.todayPnl}>{formatSignedMoney(s.todayPnl)}</Signed>
              {s.todayPct !== null && (
                <span className="ml-1 text-xs">
                  <Signed value={s.todayPct}>{formatPct(s.todayPct, true)}</Signed>
                </span>
              )}
            </>,
          ],
          ['Net P/L', <Signed value={s.net}>{formatSignedMoney(s.net)}</Signed>],
          [
            'Return on peak capital',
            <>
              <Signed value={s.returnOnPeakCapitalPct}>
                {formatPct(s.returnOnPeakCapitalPct, true)}
              </Signed>
              <span className="block text-xs font-normal text-ink-muted">
                of {formatMoney(s.peakCapital)}
              </span>
            </>,
          ],
        ];
        return (
          <li
            key={`${s.strategyId}-${s.accountId}`}
            aria-label={label}
            title={opens ? "Double-click to see this strategy's performance" : undefined}
            className={cx(
              'rounded-lg border border-line bg-surface p-3 text-sm',
              opens && 'cursor-pointer select-none hover:bg-surface-2',
            )}
            onDoubleClick={opens ? () => onOpen(s.strategyId) : undefined}
          >
            {/* Number and name on their own line, as on the running-strategy cards (N247). */}
            <p className="font-semibold break-words">
              {s.strategyNumber && (
                <span className="mr-1.5 font-mono text-xs font-normal">{s.strategyNumber}</span>
              )}
              {s.strategyName}
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
              <StrategyTypeTag category={s.category} />
              <AccountLabel name={s.accountName} mode={s.accountMode} />
            </div>
            <dl className="mt-2 grid grid-cols-3 gap-x-3 gap-y-1.5">
              {cells.map(([k, v]) => (
                <div key={k} className="min-w-0">
                  <dt className="text-xs leading-tight text-ink-muted">{k}</dt>
                  <dd className="text-sm leading-tight font-medium tabular-nums">{v}</dd>
                </div>
              ))}
            </dl>
            {opens && (
              <div className="mt-1 -ml-3 flex gap-1">
                <Button size="sm" variant="ghost" onClick={() => onOpen(s.strategyId)}>
                  Show its performance
                </Button>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
