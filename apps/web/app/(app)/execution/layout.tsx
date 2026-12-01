import { asc, schema, sql, withTenant } from '@tm/db';
import type { ReactNode } from 'react';
import { ExecutionView } from '@/components/orders/orders-view';
import { appDb } from '@/lib/server/db';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';

/**
 * The Execution view (brief v0.3 §3.1): one layout for its three tabs, so the
 * data, filters and live updates carry over when you switch tabs. The filters
 * come from the address (Step 0), read in the view.
 */
export default async function ExecutionLayout({ children }: { children: ReactNode }) {
  const tenant = await requireTenant();
  const profile = await getProfile(tenant);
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
    <>
      <ExecutionView
        prefs={{ timeZone: profile.timezone, locale: profile.locale }}
        strategies={strategies}
        instruments={instruments}
        accounts={accounts}
      />
      {children}
    </>
  );
}
