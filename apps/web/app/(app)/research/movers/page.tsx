import { listTenantInstruments, loadMarketLists, withTenant } from '@tm/db';
import type { Metadata } from 'next';
import {
  MarketLists,
  type MarketListKindView,
  type MarketListView,
} from '@/components/research/market-lists';
import { ResearchNav } from '@/components/research/research-nav';
import { appDb } from '@/lib/server/db';
import { requireTenant } from '@/lib/server/session';

export const metadata: Metadata = { title: 'Movers · Quantitative Research' };
export const dynamic = 'force-dynamic';

const KINDS = new Set<string>(['most_active_volume', 'most_active_trades', 'gainers', 'losers']);

/**
 * Research › Movers (N665, ADR 0181): Alpaca's most active and top mover
 * lists, as the worker stored them, shared by everyone. A symbol the app
 * knows opens its price chart.
 */
export default async function MoversPage() {
  const tenant = await requireTenant();
  const lists = await withTenant(appDb(), tenant, async (tx) => {
    const [stored, instruments] = await Promise.all([
      loadMarketLists(tx),
      listTenantInstruments(tx),
    ]);
    const ids = new Map(
      instruments.filter((i) => i.assetClass !== 'option').map((i) => [i.symbol, i.id]),
    );
    return stored
      .filter((l) => KINDS.has(l.kind))
      .map((l): MarketListView => ({
        kind: l.kind as MarketListKindView,
        asOf: l.asOf?.toISOString() ?? null,
        rows: l.rows.map((r) => ({ ...r, instrumentId: ids.get(r.symbol) ?? null })),
      }));
  });
  return (
    <>
      <ResearchNav />
      <MarketLists lists={lists} />
    </>
  );
}
