'use client';

import { cx, PageTabs, pageTabActiveClass, pageTabClass } from '@tm/ui';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { AccountButtons } from '@/components/performance/account-buttons';
import { PERFORMANCE_TABS, performanceTabPath, type PerformanceTab } from '@/lib/performance-tabs';

/**
 * Performance's two tabs, Results and Accounts (N483), standing in for its
 * title (N484), with the account buttons (N473) at the end of their row,
 * after Results' quick date ranges (N491). Switching tab keeps the chosen account and paper/live mode.
 */
export function PerformanceHeader({
  tab,
  accounts,
  mode,
  accountId,
  onAccountChange,
  dates,
}: {
  tab: PerformanceTab;
  accounts: readonly { id: string; name: string; mode: 'paper' | 'live'; on: boolean }[];
  mode: 'paper' | 'live';
  accountId: string | undefined;
  onAccountChange: (accountId: string | undefined) => void;
  /** Results' quick date range buttons (N491), before the account buttons. */
  dates?: ReactNode;
}) {
  return (
    // The tabs are the page heading (N484), the account buttons at the row's end.
    <PageTabs
      title="Performance"
      label="Performance"
      className="!mb-0"
      phoneHideTabs
      actions={
        <div className="flex flex-wrap items-center gap-3">
          {dates}
          <AccountButtons
            accounts={accounts}
            mode={mode}
            accountId={accountId}
            onChange={onAccountChange}
          />
        </div>
      }
    >
      {PERFORMANCE_TABS.map((t) => {
        const active = tab === t.id;
        return (
          <li key={t.id}>
            <Link
              href={performanceTabPath(t.id, { accountId, mode })}
              aria-current={active ? 'page' : undefined}
              className={cx(pageTabClass, active && pageTabActiveClass)}
            >
              {t.label}
            </Link>
          </li>
        );
      })}
    </PageTabs>
  );
}
