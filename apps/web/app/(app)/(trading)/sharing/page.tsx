import { listShares, withTenant } from '@tm/db';
import { EmptyState } from '@tm/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { BulkAnswer, type PendingShare } from './bulk-answer';
import { SharingTable } from './sharing-table';
import { appDb } from '@/lib/server/db';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';
import { TradingStrategyNav } from '@/components/trading/trading-strategy-nav';

export const metadata: Metadata = { title: 'Sharing' };

type SearchParams = Record<string, string | string[] | undefined>;

/** Strategies shared with you, and the ones you shared (ADR 0056). */
export default async function SharingPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const tenant = await requireTenant();
  const profile = await getProfile(tenant);
  const prefs = { timeZone: profile.timezone, locale: profile.locale };
  const raw = await searchParams;
  const box = raw.box === 'sent' ? 'sent' : 'received';
  const items = await withTenant(appDb(), tenant, (tx) => listShares(tx, tenant.userId, { box }));
  const pending = items.filter((s) => s.status === 'pending').length;
  // What the recipient can still answer, for the tick boxes (N155).
  const answerable: PendingShare[] =
    box === 'received'
      ? items
          .filter((s) => s.status === 'pending')
          .map((s) => ({ id: s.id, label: `${s.sourceNumber} ${s.sourceName}` }))
      : [];

  return (
    <>
      <TradingStrategyNav heading />
      <nav aria-label="Sharing" className="mb-4 flex gap-2 border-b border-line">
        {(['received', 'sent'] as const).map((b) => (
          <Link
            key={b}
            href={b === 'received' ? '/sharing' : '/sharing?box=sent'}
            aria-current={box === b ? 'page' : undefined}
            className={`-mb-px border-b-2 px-3 py-2 text-sm ${
              box === b
                ? 'border-accent font-semibold text-ink'
                : 'border-transparent text-ink-muted'
            }`}
          >
            {b === 'received' ? 'Shared with me' : 'Shared by me'}
          </Link>
        ))}
      </nav>

      {items.length === 0 ? (
        <EmptyState
          title={
            box === 'received' ? 'Nothing shared with you yet' : 'You haven’t shared anything yet'
          }
        >
          {box === 'received'
            ? 'When a member shares a theory or strategy with you, it shows here for you to accept or decline.'
            : 'Use Share on a Library theory or a Strategy Lab strategy to send someone a copy.'}
        </EmptyState>
      ) : (
        <>
          {box === 'received' && pending > 0 && (
            <p className="mb-2 text-sm" aria-live="polite">
              {pending === 1 ? '1 share is' : `${pending} shares are`} waiting for your answer.
            </p>
          )}
          <BulkAnswer pending={answerable}>
            <SharingTable box={box} items={items} answerable={answerable} prefs={prefs} />
          </BulkAnswer>
        </>
      )}
    </>
  );
}
