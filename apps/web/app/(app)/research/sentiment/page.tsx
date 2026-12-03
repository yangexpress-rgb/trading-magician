import {
  getScanState,
  latestSentimentDay,
  listTenantInstruments,
  loadIndexSnapshots,
  loadSentimentDays,
  loadSentimentReading,
  sentimentCoverage,
  withTenant,
} from '@tm/db';
import {
  CNN_DISPLAY_TERMS,
  FNG_SYMBOL,
  fngFreshness,
  nyDate,
  stripListings,
  stripRow,
  type StripRow,
} from '@tm/domain';
import { PageHeader } from '@tm/ui';
import type { Metadata } from 'next';
import { IndicesStrip } from '@/components/research/indices-strip';
import { ResearchNav } from '@/components/research/research-nav';
import {
  SentimentView,
  type SentimentComponents,
  type SentimentData,
} from '@/components/research/sentiment-view';
import { appDb } from '@/lib/server/db';
import { getProfile } from '@/lib/server/profile';
import { requireTenant } from '@/lib/server/session';

export const metadata: Metadata = { title: 'Sentiment · Quantitative Research' };
export const dynamic = 'force-dynamic';

const STRIP_ATTRIBUTION =
  'Delayed quotes and S&P 500 closes: Cboe Global Markets. Nasdaq-100 closes: FRED. S&P 500 index: S&P Dow Jones Indices; Nasdaq-100 index: Nasdaq, Inc.';

/**
 * Research › Sentiment (Fear & Greed brief v0.2 §6, N498, ADR 0140): CNN's
 * Fear & Greed Index from the app's stored series, never fetched live from
 * CNN. The indices strip first, then the mood chart (F&G with SPY, QQQ and the
 * VIX, mood chart brief v0.2, N505), then the F&G headline number (N527),
 * components and plumbing.
 */
export default async function SentimentPage() {
  const tenant = await requireTenant();
  const profile = await getProfile(tenant);
  const now = new Date();
  let strip: StripRow[] = [];
  const data = await withTenant(appDb(), tenant, async (tx): Promise<SentimentData> => {
    const [reading, cover, latest, poll, backfill, instruments, snapshots] = await Promise.all([
      loadSentimentReading(tx),
      sentimentCoverage(tx),
      latestSentimentDay(tx),
      getScanState(tx, 'fng_poll'),
      getScanState(tx, 'fng_backfill'),
      listTenantInstruments(tx),
      loadIndexSnapshots(tx),
    ]);
    // The indices strip (N524, ADR 0146): stored by the worker, never fetched here.
    const bySymbol = new Map(snapshots.map((r) => [r.symbol, r.snapshot]));
    strip = stripListings().map((l) => stripRow(l, bySymbol.get(l.symbol) ?? null, now));
    const days = cover.first ? await loadSentimentDays(tx, cover.first, nyDate(now)) : [];
    const id = (symbol: string, cls: string) =>
      instruments.find((i) => i.symbol === symbol && i.assetClass === cls)?.id ?? null;
    return {
      reading: reading ? { ...reading.reading, fetchedAt: reading.fetchedAt.toISOString() } : null,
      history: days.map((d) => [d.date, Number(d.score)] as [string, number]),
      latestDay: latest
        ? {
            date: latest.date,
            score: Number(latest.score),
            rating: latest.rating,
            components: (latest.components ?? null) as SentimentComponents | null,
          }
        : null,
      componentsSince: cover.firstWithComponents,
      freshness: fngFreshness(cover.last ?? undefined, now),
      health: {
        pollStatus: poll?.status ?? null,
        lastPollAt: poll?.lastRunAt?.toISOString() ?? null,
        lastOkAt: poll?.lastOkAt?.toISOString() ?? null,
        lastError: poll?.status === 'failed' ? (poll.lastError ?? null) : null,
        backfillNote: backfill?.note ?? null,
        backfillStatus: backfill?.status ?? null,
      },
      attribution: CNN_DISPLAY_TERMS.attribution,
      chart: {
        fngId: id(FNG_SYMBOL, 'index'),
        spyId: id('SPY', 'etf'),
        qqqId: id('QQQ', 'etf'),
        vixId: id('VIX', 'index'),
      },
    };
  });
  return (
    <>
      <PageHeader
        title="Quantitative Research"
        description="Market sentiment from the series the app stores each evening, starting with CNN's Fear & Greed Index."
      />
      <ResearchNav />
      <div className="mb-6">
        <IndicesStrip
          rows={strip}
          prefs={{ timeZone: profile.timezone, locale: profile.locale }}
          attribution={STRIP_ATTRIBUTION}
        />
      </div>
      <SentimentView data={data} prefs={{ timeZone: profile.timezone, locale: profile.locale }} />
    </>
  );
}
