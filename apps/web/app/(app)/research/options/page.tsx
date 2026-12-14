import { activeOptionsFeed, listTenantInstruments, withTenant } from '@tm/db';
import {
  asChainLayout,
  CHAIN_STRIKE_WINDOWS,
  type ChainSideChoice,
  type ChainStrikeWindow,
} from '@tm/domain';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { OptionChainTool } from '@/components/research/option-chain-tool';
import { ResearchNav } from '@/components/research/research-nav';
import { LAST_VIEW_COOKIE, parseLastView } from '@/lib/research-last-view';
import { appDb } from '@/lib/server/db';
import { hasMarketSearch } from '@/lib/server/market-search';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';

export const metadata: Metadata = { title: 'Option chain' };

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * Research › Option chain (option chain brief v0.2 §4, N563, ADR 0155): the
 * two-sided chain for one stock or ETF, at full page width. The address
 * carries the instrument, expiry, strike window and side.
 */
export default async function OptionChainPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const tenant = await requireTenant();
  const { instruments, canSearchMarket, optionsFeed } = await withTenant(
    appDb(),
    tenant,
    async (tx) => ({
      instruments: await listTenantInstruments(tx),
      canSearchMarket: await hasMarketSearch(tx),
      optionsFeed: (await activeOptionsFeed(tx))?.name ?? null,
    }),
  );
  // The person's own Chain layout (N722); Standard unless they picked Mirrored.
  const layout = asChainLayout((await getProfile(tenant)).chainLayout);
  const tradable = instruments.filter((i) => i.kind !== 'indicator_only');
  // Without an instrument in the address, open on the one Price charts last showed (N279).
  const askedFor = one(params.instrument);
  const last = askedFor ? null : parseLastView((await cookies()).get(LAST_VIEW_COOKIE)?.value);
  const wanted = askedFor ?? last?.instrumentId;
  const instrumentId =
    tradable.find((i) => i.id === wanted)?.id ??
    tradable.find((i) => i.symbol === 'SPY')?.id ??
    tradable[0]?.id ??
    null;
  const rawExpiry = one(params.expiry);
  const rawWindow = one(params.strikes);
  // No window in the address: the tool picks one from the price once the chain loads (N618).
  const window: ChainStrikeWindow | undefined =
    rawWindow === 'all'
      ? null
      : // Links from before N723 name the old ±$10 window; they open on ±$12.
        CHAIN_STRIKE_WINDOWS.find(
          (w) => w !== null && String(w) === (rawWindow === 'usd10' ? 'usd12' : rawWindow),
        );
  const rawSide = one(params.side);
  const side: ChainSideChoice | null =
    rawSide === 'calls' || rawSide === 'puts' || rawSide === 'both' ? rawSide : null;

  return (
    <>
      <ResearchNav />
      <OptionChainTool
        instruments={instruments}
        canSearchMarket={canSearchMarket}
        optionsFeed={optionsFeed}
        layout={layout}
        initial={{
          instrumentId,
          expiry: rawExpiry && /^\d{4}-\d{2}-\d{2}$/.test(rawExpiry) ? rawExpiry : null,
          window,
          side,
        }}
      />
    </>
  );
}
