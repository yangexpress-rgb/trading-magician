import { asc, schema, sql, withTenant } from '@tm/db';
import type { Metadata } from 'next';
import { OrdersView } from '@/components/orders/orders-view';
import { parseOrderFilters } from '@/lib/order-filters';
import { appDb } from '@/lib/server/db';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';

export const metadata: Metadata = { title: 'Orders' };

type SearchParams = Record<string, string | string[] | undefined>;

export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const tenant = await requireTenant();
  const profile = await getProfile(tenant);
  const raw = await searchParams;
  const one = (k: string) => (Array.isArray(raw[k]) ? raw[k][0] : raw[k]) || undefined;

  // Read on the server from a plain module, so links open filtered (Step 0 of the
  // Execution view brief): unknown or malformed filters are dropped, not errors.
  const filters = parseOrderFilters(one);

  const { strategies, instruments, accounts } = await withTenant(appDb(), tenant, async (tx) => ({
    strategies: await tx
      .select({
        id: schema.strategies.id,
        name: schema.strategies.name,
        labNumber: schema.strategies.labNumber,
      })
      .from(schema.strategies)
      .where(sql`${schema.strategies.deletedAt} is null`)
      .orderBy(asc(schema.strategies.name)),
    instruments: await tx
      .select({ id: schema.instruments.id, symbol: schema.instruments.symbol })
      .from(schema.instruments)
      .orderBy(asc(schema.instruments.symbol)),
    accounts: await tx
      .select({
        id: schema.tradingAccounts.id,
        nickname: schema.tradingAccounts.nickname,
        mode: schema.tradingAccounts.mode,
      })
      .from(schema.tradingAccounts)
      .orderBy(asc(schema.tradingAccounts.nickname)),
  }));

  return (
    <OrdersView
      prefs={{ timeZone: profile.timezone, locale: profile.locale }}
      initialFilters={filters}
      started={one('started')}
      strategies={strategies}
      instruments={instruments}
      accounts={accounts}
    />
  );
}
