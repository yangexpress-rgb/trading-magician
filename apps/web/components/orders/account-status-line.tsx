'use client';

import Link from 'next/link';
import { useAccountMonitor } from '@/components/performance/accounts-section';
import { ordersStatusLine } from '@/lib/account-monitor-text';

/**
 * One line per account on Orders (account monitoring brief v0.2 §2; N472,
 * ADR 0139), where orders are watched: a shortfall, a halt or exposure above
 * 2×, linking to the account's card on Performance. Nothing shows when every
 * account is fine.
 */
export function AccountStatusLine({ accountId }: { accountId: string | undefined }) {
  const { data } = useAccountMonitor(accountId, 'paper');
  const lines = (data?.cards ?? []).flatMap((card) => {
    const text = ordersStatusLine(card);
    return text ? [{ card, text }] : [];
  });
  if (lines.length === 0) return null;
  return (
    <ul className="mb-4 space-y-1" aria-label="Account status">
      {lines.map(({ card, text }) => (
        <li
          key={card.accountId}
          role="status"
          className="rounded border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-warn"
        >
          {text}{' '}
          <Link
            href={`/performance?account=${card.accountId}#account-${card.accountId}`}
            className="underline"
          >
            See the account
          </Link>
        </li>
      ))}
    </ul>
  );
}
