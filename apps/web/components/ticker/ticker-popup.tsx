'use client';

import {
  ApiError,
  type InstrumentOptionDto,
  type NewsReportDto,
  type TickerDto,
} from '@tm/contracts';
import {
  CHART_RANGES,
  defaultChartInterval,
  formatDateTime,
  type ChartRange,
  type DisplayPreferences,
  type NewsArticle,
} from '@tm/domain';
import { Alert, Badge, Dialog } from '@tm/ui';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useDisplayPrefs } from '@/components/display-prefs';
import { CompanyDetails } from '@/components/research/company-panel';
import { PriceChart } from '@/components/research/price-chart';
import { useChartHistory } from '@/components/research/use-chart-history';
import { Segmented } from '@/components/segmented';
import { Signed } from '@/components/signed';
import { apiClient } from '@/lib/api-client';
import { formatPrice, RANGE_LABELS, RANGE_NAMES } from '@/lib/research-text';
import { TickerPopupContext } from './ticker';

type Tab = 'chart' | 'news' | 'profile';
const TABS: { value: Tab; label: string }[] = [
  { value: 'chart', label: 'Chart' },
  { value: 'news', label: 'News' },
  { value: 'profile', label: 'Profile' },
];
/** A quick look: three months of daily bars, the range the person changes from. */
const OPENING_RANGE: ChartRange = '3m';
const POLL_MS = 700;
const GIVE_UP_MS = 45_000;

/**
 * Holds the one ticker pop-up of the page (N659, ADR 0180). Every `<Ticker>`
 * inside opens it; it sits outside lists and rows, so nothing under it
 * reacts to presses inside it. Moving to another page closes it.
 */
export function TickerPopupProvider({ children }: { children: ReactNode }) {
  const [ticker, setTicker] = useState<string | null>(null);
  const pathname = usePathname();
  useEffect(() => setTicker(null), [pathname]);
  const open = useCallback((t: string) => setTicker(t), []);
  const close = useCallback(() => setTicker(null), []);
  return (
    <TickerPopupContext.Provider value={open}>
      {children}
      <Dialog open={ticker !== null} onClose={close} title={ticker ?? ''} size="xl">
        {ticker && <TickerSheet key={ticker} symbol={ticker} onClose={close} />}
      </Dialog>
    </TickerPopupContext.Provider>
  );
}

/** Polls until the worker settles a request that starts out pending. */
async function settle<T extends { status: string }>(
  first: T,
  again: () => Promise<T>,
  stale: () => boolean,
): Promise<T | null> {
  let r = first;
  const deadline = Date.now() + GIVE_UP_MS;
  while (r.status === 'pending') {
    if (stale() || Date.now() > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    if (stale()) return null;
    r = await again();
  }
  return r;
}

/** The ticker's registered instrument, looked up through the data feed when nobody has yet. */
function useTicker(symbol: string) {
  const [info, setInfo] = useState<TickerDto | null>(null);
  const [instrument, setInstrument] = useState<InstrumentOptionDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [looking, setLooking] = useState(true);
  useEffect(() => {
    let gone = false;
    const stale = () => gone;
    void (async () => {
      try {
        const t = await apiClient.research.ticker(symbol);
        if (gone) return;
        setInfo(t);
        if (t.instrument) {
          setInstrument(t.instrument);
          return;
        }
        const first = await apiClient.instruments.lookup({ symbol });
        const l = await settle(first, () => apiClient.instruments.getLookup(first.id), stale);
        if (gone) return;
        if (l?.status === 'found' && l.instrument) setInstrument(l.instrument);
        else setError(l?.message ?? `Could not find ${symbol} through the data feed.`);
      } catch (err) {
        if (!gone) setError(err instanceof ApiError ? err.message : `Could not load ${symbol}.`);
      } finally {
        if (!gone) setLooking(false);
      }
    })();
    return () => {
      gone = true;
    };
  }, [symbol]);
  return { info, instrument, error, looking };
}

function TickerSheet({ symbol, onClose }: { symbol: string; onClose: () => void }) {
  const { info, instrument, error, looking } = useTicker(symbol);
  const [tab, setTab] = useState<Tab>('chart');
  // Each tab loads the first time it is shown, then stays as it was.
  const [seen, setSeen] = useState<ReadonlySet<Tab>>(new Set(['chart']));
  const [lastPrice, setLastPrice] = useState<number | null>(null);
  const show = (t: Tab) => {
    setTab(t);
    setSeen((s) => new Set(s).add(t));
  };
  const index = instrument?.kind === 'indicator_only' || instrument?.assetClass === 'index';

  return (
    <div className="space-y-4" data-ticker-popup={symbol}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-sm text-ink-muted">
          {instrument ? instrument.displayName : looking ? `Finding ${symbol}…` : ''}
        </p>
        <div className="flex items-center gap-2">
          {instrument && (
            <Link
              href={`/research?instrument=${encodeURIComponent(instrument.id)}`}
              className="text-sm underline phone:hidden"
              onClick={onClose}
            >
              Open in Price charts
            </Link>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-line px-3 py-1 text-sm hover:bg-surface-2 phone:min-h-11"
          >
            Close<span className="sr-only"> {symbol}</span>
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented
          label="Show"
          showLabel={false}
          phoneFull
          value={tab}
          options={TABS}
          onChange={show}
        />
      </div>

      {error && <Alert>{error}</Alert>}

      <section hidden={tab !== 'chart'} aria-label={`${symbol} chart`}>
        {instrument ? (
          <TickerChart instrument={instrument} onLastPrice={setLastPrice} />
        ) : (
          looking && <p className="py-10 text-center text-sm text-ink-muted">Loading…</p>
        )}
      </section>

      <section hidden={tab !== 'news'} aria-label={`${symbol} news`}>
        {seen.has('news') && <TickerNews symbol={symbol} />}
      </section>

      <section hidden={tab !== 'profile'} aria-label={`${symbol} profile`}>
        {seen.has('profile') &&
          (index ? (
            <p className="text-sm text-ink-muted">
              An index has no company behind it, so there is no profile to show.
            </p>
          ) : info ? (
            <CompanyDetails
              instrument={instrument ?? { symbol, venue: 'US', assetClass: 'stock' }}
              price={lastPrice}
              companyFeed={info.companyFeed}
            />
          ) : (
            <p className="text-sm text-ink-muted">Loading…</p>
          ))}
      </section>
    </div>
  );
}

/** The Price charts chart (ADR 0029) for one symbol, with a Range row and the change over it. */
function TickerChart({
  instrument,
  onLastPrice,
}: {
  instrument: InstrumentOptionDto;
  onLastPrice: (price: number | null) => void;
}) {
  const [range, setRange] = useState<ChartRange>(OPENING_RANGE);
  const interval = defaultChartInterval(range);
  const history = useChartHistory({
    instrumentId: instrument.id,
    range,
    interval,
    end: null,
    compare: [],
  });
  const { chart, loading, error } = history;
  const showing = chart && chart.instrument.id === instrument.id ? chart : null;
  const bars = useMemo(
    () => (showing ? (history.series[instrument.id]?.bars ?? []) : []),
    [showing, instrument.id, history.series],
  );
  const first = bars[0];
  const last = bars.at(-1);
  const reported = useRef<number | null>(null);
  useEffect(() => {
    const p = last?.close ?? null;
    if (p !== reported.current) {
      reported.current = p;
      onLastPrice(p);
    }
  }, [last, onLastPrice]);
  const change = first && last && first.close > 0 ? (last.close / first.close - 1) * 100 : null;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="flex items-baseline gap-3">
          {last && (
            <span className="text-xl font-semibold tabular-nums text-content-strong">
              {formatPrice(last.close)}
            </span>
          )}
          {change !== null && (
            <span className="text-sm tabular-nums" title={`Change over ${RANGE_NAMES[range]}`}>
              <Signed value={change}>{`${change > 0 ? '+' : ''}${change.toFixed(2)}%`}</Signed>{' '}
              <span className="text-ink-muted">{RANGE_NAMES[range]}</span>
            </span>
          )}
        </p>
        <Segmented
          label="Range"
          showLabel={false}
          phoneFull
          value={range}
          options={CHART_RANGES.map((r) => ({
            value: r,
            label: RANGE_LABELS[r],
            title: RANGE_NAMES[r],
          }))}
          onChange={setRange}
        />
      </div>
      <p role="status" aria-live="polite" className="sr-only">
        {loading ? `Loading ${instrument.symbol} prices…` : ''}
      </p>
      {error && <Alert>{error}</Alert>}
      {showing && bars.length > 0 ? (
        <PriceChart
          symbol={showing.instrument.symbol}
          bars={bars}
          interval={showing.interval}
          range={showing.range}
          style="line"
          dimmed={loading}
          openingCount={history.openingCount}
          resetKey={showing.id}
          extending={history.extending}
          atStart={history.atStart}
          atLatest={history.atLatest}
          onNeedEarlier={history.loadEarlier}
          onNeedLater={history.loadLater}
        />
      ) : error && !loading ? null : (
        <p className="py-10 text-center text-sm text-ink-muted">
          {loading || !showing
            ? `Loading ${instrument.symbol} prices…`
            : 'No prices in this range yet.'}
        </p>
      )}
      {showing?.source && (
        <p className="text-xs text-ink-muted">
          <Badge>{`Prices from ${showing.source}`}</Badge>
        </p>
      )}
    </div>
  );
}

/** "Dec 9, 6:32 AM PST" in the Profile time zone (N676). */
const newsTime = (iso: string, prefs: DisplayPreferences) =>
  formatDateTime(iso, prefs, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });

/** How long ago, in words a glance takes in: "5 min ago", "3 h ago", then the date. */
export function newsAge(publishedAt: string, now: number, prefs: DisplayPreferences): string {
  const mins = Math.max(0, Math.round((now - Date.parse(publishedAt)) / 60_000));
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return newsTime(publishedAt, prefs);
}

/** The ticker's latest headlines from the price feed's news service (N659, ADR 0180). */
function TickerNews({ symbol }: { symbol: string }) {
  const prefs = useDisplayPrefs();
  const [report, setReport] = useState<NewsReportDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let gone = false;
    void (async () => {
      try {
        const first = await apiClient.research.news({ symbol });
        const r = await settle(
          first,
          () => apiClient.research.getNews(first.id),
          () => gone,
        );
        if (gone) return;
        if (!r) setError('The news is taking longer than expected. Try again in a minute.');
        else if (r.status === 'failed') setError(r.message ?? 'The news could not be loaded.');
        else setReport(r);
      } catch (err) {
        if (!gone) setError(err instanceof ApiError ? err.message : 'Could not load the news.');
      } finally {
        if (!gone) setLoading(false);
      }
    })();
    return () => {
      gone = true;
    };
  }, [symbol]);

  if (loading) return <p className="py-6 text-sm text-ink-muted">Loading {symbol} news…</p>;
  if (error) return <Alert>{error}</Alert>;
  const articles: NewsArticle[] = report?.articles ?? [];
  if (articles.length === 0)
    return <p className="py-6 text-sm text-ink-muted">No recent news about {symbol}.</p>;
  const now = Date.now();
  return (
    <div className="space-y-3">
      <ul className="divide-y divide-line" aria-label={`${symbol} headlines`}>
        {articles.map((a) => (
          <li key={a.id} className="py-3">
            <div className="min-w-0">
              <p className="font-medium text-content">
                {a.url ? (
                  <a
                    href={a.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hover:underline"
                  >
                    {a.headline}
                  </a>
                ) : (
                  a.headline
                )}
              </p>
              {a.summary && (
                <p className="mt-0.5 line-clamp-2 text-sm text-ink-muted">{a.summary}</p>
              )}
              <p className="mt-1 text-xs text-ink-muted">
                <time dateTime={a.publishedAt} title={newsTime(a.publishedAt, prefs)}>
                  {newsAge(a.publishedAt, now, prefs)}
                </time>
                {' · '}
                {a.source}
                {a.symbols.length > 1 &&
                  ` · also ${a.symbols
                    .filter((s) => s !== symbol)
                    .slice(0, 4)
                    .join(', ')}`}
              </p>
            </div>
          </li>
        ))}
      </ul>
      {report?.source && (
        <p className="text-xs text-ink-muted">
          <Badge>{`News from ${report.source}`}</Badge> Headlines open on the publisher’s site.
        </p>
      )}
    </div>
  );
}
