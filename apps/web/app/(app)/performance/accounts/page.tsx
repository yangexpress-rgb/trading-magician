import { asc, schema, withTenant } from '@tm/db';
import type { Metadata } from 'next';
import { AccountsView } from '@/components/performance/accounts-view';
import { filtersFromSearch } from '@/lib/performance-text';
import { appDb } from '@/lib/server/db';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';

export const metadata: Metadata = { title: 'Accounts · Performance' };

type SearchParams = Record<string, string | string[] | undefined>;

/** Performance › Accounts (N483): account monitoring on its own tab. */
export default async function PerformanceAccountsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const tenant = await requireTenant();
  const profile = await getProfile(tenant);
  const raw = await searchParams;
  const one = (k: string) => (Array.isArray(raw[k]) ? raw[k][0] : raw[k]) || undefined;
  // Only the account and mode apply here; bad values are dropped, as on Results.
  const { accountId, mode } = filtersFromSearch(one);

  const accounts = await withTenant(appDb(), tenant, (tx) =>
    tx
      .select({
        id: schema.tradingAccounts.id,
        name: schema.tradingAccounts.nickname,
        mode: schema.tradingAccounts.mode,
      })
      .from(schema.tradingAccounts)
      .orderBy(asc(schema.tradingAccounts.nickname)),
  );

  return (
    <AccountsView
      prefs={{ timeZone: profile.timezone, locale: profile.locale }}
      accounts={accounts}
      initial={{ accountId, mode }}
    />
  );
}
