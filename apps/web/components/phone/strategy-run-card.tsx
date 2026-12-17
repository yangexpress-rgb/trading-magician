'use client';

import type { PositionDto } from '@tm/contracts';
import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { cx } from '@tm/ui';
import { useEffect, useState } from 'react';
import { AccountLabel } from '@/components/accounts/account-label';
import { apiClient } from '@/lib/api-client';
import { formatMoney, formatSignedMoney } from '@/lib/backtest-text';
import { describeHolding } from '@/lib/order-text';
import { useExecutionStatus } from './use-decisions';

const tone = (v: string) => (Number(v) > 0 ? 'text-ok' : Number(v) < 0 ? 'text-danger' : '');

/**
 * The strategy page's run card on a phone (mobile cockpit brief v0.2 §2.5),
 * first on the page: each run's state in plain words with its "since", what it
 * holds, and its equity. Mounted only on phones, so the desktop fetches nothing.
 */
export function StrategyRunCard({
  strategyId,
  prefs,
}: {
  strategyId: string;
  prefs: DisplayPreferences;
}) {
  const { status, updatedAt } = useExecutionStatus();
  const [positions, setPositions] = useState<PositionDto[] | null>(null);
  useEffect(() => {
    let live = true;
    apiClient.positions.list().then(
      (p) => live && setPositions(p.positions),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [updatedAt]);
  const runs = status?.runtimes.filter(
    (r) => r.strategyId === strategyId && r.status !== 'stopped',
  );
  if (!runs || runs.length === 0) return null;
  const when = (iso: string) =>
    formatDateTime(iso, prefs, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  return (
    <ul aria-label="This strategy's runs" className="mb-4 space-y-2" data-phone>
      {runs.map((r) => {
        const held = positions?.filter((p) => p.runtimeId === r.id) ?? [];
        return (
          <li key={r.id} className="rounded-lg border border-line bg-surface p-3 text-sm">
            <p className="font-semibold">
              {r.status === 'paused'
                ? 'Paused'
                : r.awaitingConfirmation
                  ? 'Waiting for you to confirm Start'
                  : r.stateLabel}
            </p>
            {r.stateSince && r.status !== 'paused' && (
              <p className="text-ink-muted">since {when(r.stateSince)}</p>
            )}
            {r.pauseReason && r.status === 'paused' && (
              <p className="break-words text-ink-muted">{r.pauseReason}</p>
            )}
            <p className="mt-1 text-xs">
              <AccountLabel name={r.accountName} mode={r.accountMode} />
            </p>
            <p className="mt-1">
              <span className="text-ink-muted">Holds </span>
              {positions === null
                ? '…'
                : held.length === 0
                  ? 'nothing'
                  : held
                      .map(
                        (p) =>
                          `${describeHolding(p.quantity)} ${p.symbol}${p.marketValue === null ? '' : ` (${formatMoney(p.marketValue)})`}`,
                      )
                      .join(', ')}
            </p>
            <dl className="mt-1 grid grid-cols-3 gap-2">
              <div>
                <dt className="text-xs text-ink-muted">Equity</dt>
                <dd className="tabular-nums">{formatMoney(r.equity)}</dd>
              </div>
              <div>
                <dt className="text-xs text-ink-muted">Today</dt>
                <dd className={cx('tabular-nums', tone(r.today.pnl))}>
                  {formatSignedMoney(r.today.pnl)}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-ink-muted">Realized (this run)</dt>
                <dd className={cx('tabular-nums', tone(r.realizedPnl))}>
                  {formatSignedMoney(r.realizedPnl)}
                </dd>
              </div>
            </dl>
          </li>
        );
      })}
    </ul>
  );
}
