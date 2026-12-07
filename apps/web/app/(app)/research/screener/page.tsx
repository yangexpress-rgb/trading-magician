import { demoDataEnabled, loadRouting, sharedFeedsInUse, withTenant } from '@tm/db';
import { providerCoversVenue } from '@tm/domain';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ResearchNav } from '@/components/research/research-nav';
import { StockScreener } from '@/components/research/stock-screener';
import { appDb } from '@/lib/server/db';
import { requireTenant } from '@/lib/server/session';

export const metadata: Metadata = { title: 'Stock screener · Quantitative Research' };

/** The stock screener (Design v1.0 §11; ADR 0030): every stock the data feed covers, filtered and sorted. */
export default async function ScreenerPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const tenant = await requireTenant();
  const canScreenMarket = await withTenant(appDb(), tenant, async (tx) =>
    [
      ...(await loadRouting(tx)).feeds.values(),
      // The admin's shared price feeds, for members without one (N237).
      ...(await sharedFeedsInUse(tx, 'prices')).map((f) => ({ ...f, isActive: true })),
    ].some((f) => f.isActive && providerCoversVenue(f.provider, 'US')),
  );
  const initial = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    const value = Array.isArray(v) ? v[0] : v;
    if (value !== undefined) initial.set(k, value);
  }
  return (
    <>
      <ResearchNav />
      {/* The daily IV/RV premium-selling scan over the option universe (N644, ADR 0172). */}
      <p className="mb-3 text-sm">
        <Link href="/research/screener/iv-rv" className="text-accent hover:underline">
          IV/RV premium-selling screen (daily, option universe)
        </Link>
      </p>
      <StockScreener
        canScreenMarket={canScreenMarket}
        demoData={demoDataEnabled()}
        initialQuery={initial.toString()}
      />
    </>
  );
}
