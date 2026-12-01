'use client';

import { Button } from '@tm/ui';

/**
 * The Account filter as one toggle button per account (N473), beside the
 * Performance title: clicking one shows only that account; clicking it again
 * goes back to all accounts. Only the accounts of the chosen mode are shown,
 * plus the chosen account if it is of the other mode.
 */
export function AccountButtons({
  accounts,
  mode,
  accountId,
  onChange,
}: {
  accounts: readonly { id: string; name: string; mode: 'paper' | 'live' }[];
  mode: 'paper' | 'live';
  accountId: string | undefined;
  onChange: (accountId: string | undefined) => void;
}) {
  const shown = accounts.filter((a) => a.mode === mode || a.id === accountId);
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
            {a.name}
          </Button>
        );
      })}
    </div>
  );
}
