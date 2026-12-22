import {
  activeOptionsFeed,
  chartableInstrument,
  instrumentForSymbol,
  listTenantInstruments,
  usableFundamentalsFeed,
  withTenant,
} from '@tm/db';
import {
  CHART_INTERVALS,
  CHART_RANGES,
  chartIntervalAllowed,
  defaultChartInterval,
  nyDate,
  type ChartInterval,
  type ChartRange,
} from '@tm/domain';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { ResearchNav } from '@/components/research/research-nav';
import { ResearchWorkspace } from '@/components/research/research-workspace';
import { MAX_COMPARE } from '@/lib/chart-history';
import { LAST_VIEW_COOKIE, parseLastView } from '@/lib/research-last-view';
import { appDb } from '@/lib/server/db';
import { hasMarketSearch } from '@/lib/server/market-search';
import { requireTenant } from '@/lib/server/session';

export const metadata: Metadata = { title: 'Market' };

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** Quantitative Research (Design v1.0 §11; ADR 0029): pick a stock and chart its prices. */
export default async function ResearchPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const tenant = await requireTenant();
  const { instruments, canSearchMarket, companyFeed, optionsFeed } = await withTenant(
    appDb(),
    tenant,
    async (tx) => ({
      instruments: await listTenantInstruments(tx),
      // A real price feed, such as Alpaca, can search every US stock (ADR 0029).
      // Without a price feed of their own, the admin's shared ones search for them (N237).
      canSearchMarket: await hasMarketSearch(tx),
      // Company financials come from a company data feed, such as SEC EDGAR (ADR 0031).
      companyFeed: (await usableFundamentalsFeed(tx))?.name ?? null,
      // Options data comes from the keyless CBOE options feed (ADR 0047, 0048).
      optionsFeed: (await activeOptionsFeed(tx))?.name ?? null,
    }),
  );
  // Without a symbol in the address, open on the one last looked at in this browser (N279).
  // Or by symbol, such as the sidebar banner's SPY and QQQ rows (N799).
  const bySymbol = one(params.symbol)?.trim().toUpperCase();
  const symbolMatch = bySymbol
    ? (instruments.find((i) => i.symbol === bySymbol) ??
      (await withTenant(appDb(), tenant, (tx) => instrumentForSymbol(tx, bySymbol))))
    : undefined;
  if (symbolMatch && !instruments.some((i) => i.id === symbolMatch.id))
    instruments.push(symbolMatch);
  const askedFor = one(params.instrument) ?? symbolMatch?.id;
  const last = askedFor ? null : parseLastView((await cookies()).get(LAST_VIEW_COOKIE)?.value);
  const wanted = askedFor ?? last?.instrumentId;
  // Any registered real stock, ETF or index charts, whoever looked it up first (N659):
  // the ticker pop-up's "Open in Price charts" can name one this person never looked up.
  if (wanted && !instruments.some((i) => i.id === wanted)) {
    const extra = await withTenant(appDb(), tenant, (tx) => chartableInstrument(tx, wanted));
    if (extra) instruments.push(extra);
  }
  const rawRange = one(params.range) as ChartRange;
  const rawInterval = one(params.interval) as ChartInterval;
  const range = CHART_RANGES.includes(rawRange) ? rawRange : '1d';
  const interval =
    CHART_INTERVALS.includes(rawInterval) && chartIntervalAllowed(range, rawInterval)
      ? rawInterval
      : defaultChartInterval(range);
  // A chart can end on an earlier date (N196) and compare other symbols (N198).
  const rawDate = one(params.date);
  const end =
    rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) && rawDate < nyDate(new Date()) ? rawDate : null;
  const compare = [
    ...new Set(
      (one(params.compare) ?? last?.compare.join(',') ?? '')
        .split(',')
        .filter((id) => instruments.some((i) => i.id === id)),
    ),
  ].slice(0, MAX_COMPARE);
  const instrumentId =
    instruments.find((i) => i.id === wanted)?.id ??
    // With demo data on (tests only, ADR 0039), start on the broad-market demo ETF.
    instruments.find((i) => i.symbol === 'DEMO-IDX')?.id ??
    instruments[0]?.id ??
    null;

  return (
    <>
      <ResearchNav />
      <ResearchWorkspace
        instruments={instruments}
        canSearchMarket={canSearchMarket}
        companyFeed={companyFeed}
        optionsFeed={optionsFeed}
        initial={{
          instrumentId,
          range,
          interval,
          // A line unless the address asks for candles (N497; N203 had candles).
          style: one(params.style) === 'candles' ? 'candles' : 'line',
          end,
          compare,
        }}
      />
    </>
  );
}
