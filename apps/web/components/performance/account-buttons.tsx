'use client';

import { Button } from '@tm/ui';
import { accountButtonText, buttonAccounts } from '@/components/accounts/account-label';

/**
 * The Account filter as one toggle button per account (N473), beside the
 * Performance title: clicking one shows only that account; clicking it again
 * goes back to all accounts. Only the accounts of the chosen mode are shown,
 * plus the chosen account if it is of the other mode. Only accounts turned on get
 * a button, labelled PAPER-Alpaca ****4BD4 (N487).
 */
export function AccountButtons({
  accounts,
  mode,
  accountId,
  onChange,
}: {
  accounts: readonly { id: string; name: string; mode: 'paper' | 'live'; on: boolean }[];
  mode: 'paper' | 'live';
  accountId: string | undefined;
  onChange: (accountId: string | undefined) => void;
}) {
  const shown = buttonAccounts(accounts, accountId).filter(
    (a) => a.mode === mode || a.id === accountId,
  );
  if (shown.length === 0) return null;
  return (
    <div role="group" aria-label="Account" className="flex flex-wrap gap-1">
      {shown.map((a) => {
        const on = a.id === accountId;
        return (
          <Button
            key={a.id}
            size="sm"
            variant={on ? 'primary' : 'secondary'}
            aria-pressed={on}
            title={on ? 'Show all accounts' : `Only ${a.name}`}
            onClick={() => onChange(on ? undefined : a.id)}
          >
            {accountButtonText(a.name, a.mode)}
          </Button>
        );
      })}
    </div>
  );
}
