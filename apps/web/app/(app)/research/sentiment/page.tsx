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
  estimateGapSummary,
  fngStripRow,
  INDEX_ESTIMATE_PROXIES,
  nyDate,
  stripListings,
  stripRow,
  type StripRow,
} from '@tm/domain';
import type { Metadata } from 'next';
import { IndicesStrip, type EstimateAccuracy } from '@/components/research/indices-strip';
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
  'Live estimates: SPY and QQQ prices from Alpaca (SIP). Delayed quotes and S&P 500 closes: Cboe Global Markets. Nasdaq-100 closes: FRED. S&P 500 index: S&P Dow Jones Indices; Nasdaq-100 index: Nasdaq, Inc. Fear & Greed Index: CNN, from the app’s stored daily scores.';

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
  let accuracy: EstimateAccuracy[] = [];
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
    // How close the live estimates have run to Cboe's official value (N687).
    accuracy = Object.entries(INDEX_ESTIMATE_PROXIES).flatMap(([symbol, proxy]) => {
      const g = estimateGapSummary(bySymbol.get(symbol)?.estimateGaps);
      return g ? [{ symbol, proxy, ...g }] : [];
    });
    const days = cover.first ? await loadSentimentDays(tx, cover.first, nyDate(now)) : [];
    const history = days.map((d) => [d.date, Number(d.score)] as [string, number]);
    // F&G under the VIX (N552): the stored daily scores, one a day.
    strip = [...strip, fngStripRow(history)];
    const id = (symbol: string, cls: string) =>
      instruments.find((i) => i.symbol === symbol && i.assetClass === cls)?.id ?? null;
    return {
      reading: reading ? { ...reading.reading, fetchedAt: reading.fetchedAt.toISOString() } : null,
      history,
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
      <ResearchNav />
      <div className="mb-6">
        <IndicesStrip
          rows={strip}
          prefs={{ timeZone: profile.timezone, locale: profile.locale }}
          attribution={STRIP_ATTRIBUTION}
          accuracy={accuracy}
        />
      </div>
      <SentimentView data={data} prefs={{ timeZone: profile.timezone, locale: profile.locale }} />
    </>
  );
}
