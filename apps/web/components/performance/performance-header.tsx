'use client';

import { cx } from '@tm/ui';
import Link from 'next/link';
import { AccountButtons } from '@/components/performance/account-buttons';
import { PERFORMANCE_TABS, performanceTabPath, type PerformanceTab } from '@/lib/performance-tabs';

/**
 * Performance's title, the account buttons beside it (N473) and its two tabs,
 * Results and Accounts (N483), the way Execution and Quantitative Research have
 * tabs. Switching tab keeps the chosen account and paper/live mode.
 */
export function PerformanceHeader({
  tab,
  accounts,
  mode,
  accountId,
  onAccountChange,
}: {
  tab: PerformanceTab;
  accounts: readonly { id: string; name: string; mode: 'paper' | 'live' }[];
  mode: 'paper' | 'live';
  accountId: string | undefined;
  onAccountChange: (accountId: string | undefined) => void;
}) {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Performance</h1>
          <p className="mt-1 text-sm text-ink-muted">
            {tab === 'accounts'
              ? 'Each broker account: cash, equity, buying power, staged orders, books and alerts. Amounts in US dollars.'
              : 'Results by strategy, account, asset and period, from reconciled fills. Amounts in US dollars.'}
          </p>
        </div>
        <AccountButtons
          accounts={accounts}
          mode={mode}
          accountId={accountId}
          onChange={onAccountChange}
        />
      </div>
      <nav aria-label="Performance" className="overflow-x-auto border-b border-line">
        <ul className="flex gap-1">
          {PERFORMANCE_TABS.map((t) => {
            const active = tab === t.id;
            return (
              <li key={t.id}>
                <Link
                  href={performanceTabPath(t.id, { accountId, mode })}
                  aria-current={active ? 'page' : undefined}
                  className={cx(
                    'block border-b-2 border-transparent px-3 py-2 text-sm whitespace-nowrap text-ink-muted hover:text-ink',
                    active && '!border-accent font-semibold !text-ink',
                  )}
                >
                  {t.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </div>
  );
}
