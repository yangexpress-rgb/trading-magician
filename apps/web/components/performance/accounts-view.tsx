'use client';

import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { Alert, ChartIcon, EmptyState, SelectField } from '@tm/ui';
import { useEffect, useState } from 'react';
import { AccountsSection, useAccountMonitor } from '@/components/performance/accounts-section';
import { PerformanceHeader } from '@/components/performance/performance-header';
import { performanceTabPath } from '@/lib/performance-tabs';

/**
 * Performance › Accounts (N483): the account monitoring cards (N468, ADR 0139)
 * on their own tab. The account buttons and paper/live mode work as on Results
 * and carry over between the two tabs; the cards ignore dates.
 */
export function AccountsView({
  prefs,
  accounts,
  initial,
}: {
  prefs: DisplayPreferences;
  accounts: { id: string; name: string; mode: 'paper' | 'live'; on: boolean }[];
  initial: { accountId?: string | undefined; mode: 'paper' | 'live' };
}) {
  const [accountId, setAccountId] = useState(initial.accountId);
  const [mode, setMode] = useState(initial.mode);
  const { data, error } = useAccountMonitor(accountId, mode);

  // The address follows the choice, so it can be bookmarked; the hash (an
  // alert's account) is kept.
  useEffect(() => {
    const next = performanceTabPath('accounts', { accountId, mode });
    const current = `${window.location.pathname}${window.location.search}`;
    if (current === next) return;
    window.history.replaceState(null, '', `${next}${window.location.hash}`);
  }, [accountId, mode]);

  // Opened from an alert: bring that account's card into view once it has loaded.
  const loaded = data !== null;
  useEffect(() => {
    if (!loaded || !window.location.hash) return;
    document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
  }, [loaded]);

  const when = (iso: string) =>
    formatDateTime(iso, prefs, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  const empty = data !== null && data.cards.length === 0 && data.builtIn.length === 0;

  return (
    <div className="space-y-6">
      <PerformanceHeader
        tab="accounts"
        accounts={accounts}
        mode={mode}
        accountId={accountId}
        onAccountChange={setAccountId}
      />
      <form
        aria-label="Accounts filters"
        className="grid-fields gap-3"
        onSubmit={(e) => e.preventDefault()}
      >
        <SelectField
          label="Mode"
          name="mode"
          value={mode}
          onChange={(e) => setMode(e.target.value === 'live' ? 'live' : 'paper')}
        >
          <option value="paper">Paper</option>
          <option value="live">Live</option>
        </SelectField>
      </form>
      {error && <Alert>{error}</Alert>}
      {data === null ? (
        !error && <p className="text-sm">Loading accounts…</p>
      ) : empty ? (
        <EmptyState icon={<ChartIcon />} title="No accounts to show">
          {mode === 'live'
            ? 'Live trading is not available yet, so there are no live accounts.'
            : 'Add a trading account in Settings to see its cash, equity and buying power here.'}
        </EmptyState>
      ) : (
        <AccountsSection data={data} when={when} />
      )}
    </div>
  );
}
