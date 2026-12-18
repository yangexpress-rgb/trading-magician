'use client';

import { TWO_DECIMALS } from '@tm/domain';
import { type InstrumentOptionDto, type OptionHistoryDto } from '@tm/contracts';
import {
  ALPACA_OPTIONS_DISPLAY_TERMS,
  expectedMoveCone,
  chainQuotesText,
  pricedAtText,
  type ConePoint,
  type LiveChainView,
} from '@tm/domain';
import { Alert, Badge, cx } from '@tm/ui';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { useDisplayPrefs } from '@/components/display-prefs';
import { apiClient } from '@/lib/api-client';
import {
  defaultChainExpiry,
  FIGURE_ROW,
  figureDetail,
  formatChainTime,
  formatExpiry,
  formatOptionFigure,
  formatPct,
  optionFigureHelp,
  optionFigureLabel,
} from '@/lib/options-text';
import { MiniLine, StrikeBars } from './options-charts';
import { ResearchSection } from './research-section';
import { useLiveChain } from './use-live-chain';

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', ...TWO_DECIMALS });
const compactUsd = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  notation: 'compact',
  ...TWO_DECIMALS,
});

/**
 * Research › Options (options data brief v2 §7, §10 item 8; ADR 0048): how far
 * the market expects the stock to move and how options are positioned, from
 * the delayed chain priced by the app itself. Never a source quote or greek
 * (§8). The chain itself is the Option chain tool's (N563): this section
 * links to it for the same expiry.
 */
export function OptionsPanel({
  instrument,
  optionsFeed,
  onCone,
}: {
  instrument: InstrumentOptionDto;
  /** The tenant's options feed, by name; null when there is none. */
  optionsFeed: string | null;
  /** Hands the expected-move cone to the price chart (null clears it). */
  onCone: (cone: ConePoint[] | null) => void;
}) {
  const prefs = useDisplayPrefs();
  const demo = instrument.venue === 'DEMO';
  const applies = !demo && optionsFeed !== null;
  const { chain, view, error, loading, refresh } = useLiveChain(applies ? instrument.symbol : null);
  const [history, setHistory] = useState<OptionHistoryDto | null>(null);

  useEffect(() => {
    setHistory(null);
    onCone(null);
    if (!applies) return;
    let stale = false;
    apiClient.research.optionHistory(instrument.symbol).then(
      (h) => !stale && setHistory(h),
      () => undefined,
    );
    return () => {
      stale = true;
    };
  }, [applies, instrument.symbol, onCone]);

  useEffect(() => {
    onCone(view ? expectedMoveCone(view) : null);
  }, [view, onCone]);

  return (
    <ResearchSection
      id="options"
      title="Options"
      extra={
        <>
          {view && (
            <button
              type="button"
              className="rounded-md border border-line px-2 py-0.5 text-xs hover:bg-surface-2 disabled:opacity-50"
              disabled={loading || chain?.status === 'pending'}
              onClick={refresh}
              title="A chain is kept for 15 minutes; after that this fetches a new one"
            >
              Refresh
            </button>
          )}
        </>
      }
    >
      {demo ? (
        <p className="text-sm text-ink-muted">
          Demo instruments have no options. Pick a real US stock or ETF to see its options data.
        </p>
      ) : optionsFeed === null ? (
        <div className="text-sm">
          <p>
            See how far the market expects this stock to move, and how its options are positioned,
            by turning on the options feed.
          </p>
          <p className="mt-1 text-ink-muted">
            Alpaca OPRA options (daily) is free and needs no key:{' '}
            <Link href="/settings/data-feeds" className="underline">
              add it under Settings › Data feeds
            </Link>
            .
          </p>
        </div>
      ) : (
        <>
          <p role="status" aria-live="polite" className="text-sm text-ink-muted">
            {loading ? `Loading ${instrument.symbol} option chain…` : ''}
          </p>
          {error && <Alert>{error}</Alert>}
          {view && <ChainView view={view} history={history} instrumentId={instrument.id} />}
          {!view && !loading && history?.latest && (
            <p className="text-sm text-ink-muted">Latest recorded day: {history.latest.date}.</p>
          )}
          {view && (
            <footer className="flex flex-wrap items-center gap-2 text-xs text-ink-muted">
              <Badge>{`Options from ${optionsFeed}`}</Badge>
              <span>
                Chain at {formatChainTime(view.chainTime, prefs)} ({chainQuotesText(view.feed)}),
                priced at {pricedAtText(view, prefs)}. IV, delta and gamma are the app’s own
                (Black–Scholes–Merton, risk-free {formatPct(view.riskFreeRate)}, dividend yield{' '}
                {formatPct(view.dividendYield)}).
              </span>
              <span className="basis-full">{ALPACA_OPTIONS_DISPLAY_TERMS.attribution}.</span>
            </footer>
          )}
        </>
      )}
    </ResearchSection>
  );
}

function ChainView({
  view,
  history,
  instrumentId,
}: {
  view: LiveChainView;
  history: OptionHistoryDto | null;
  instrumentId: string;
}) {
  const [expiry, setExpiry] = useState(() => defaultChainExpiry(view));
  useEffect(() => setExpiry(defaultChainExpiry(view)), [view]);
  const chosen = view.expiries.find((e) => e.expiry === expiry) ?? view.expiries[0];
  const [scope, setScope] = useState<'expiry' | 'all'>('expiry');

  const smile = useMemo(
    () =>
      (chosen?.strikes ?? []).map((s) => {
        // The out-of-the-money side's IV; the in-the-money side carries the same value.
        const iv =
          s.strike >= view.underlyingPrice ? (s.call?.iv ?? s.put?.iv) : (s.put?.iv ?? s.call?.iv);
        return { x: s.strike, y: iv ?? null, label: `$${s.strike}` };
      }),
    [chosen, view.underlyingPrice],
  );
  const term = view.expiries
    .filter((e) => e.daysToExpiry >= 1)
    .map((e) => ({ x: e.daysToExpiry, y: e.atmIv, label: `${e.daysToExpiry}d (${e.expiry})` }));
  const oi =
    scope === 'all'
      ? view.oiByStrike.map((o) => ({ strike: o.strike, call: o.callOi, put: o.putOi }))
      : (chosen?.strikes ?? []).map((s) => ({
          strike: s.strike,
          call: s.call?.openInterest ?? 0,
          put: s.put?.openInterest ?? 0,
        }));
  const gex =
    scope === 'all'
      ? view.gexByStrike.map((g) => ({ strike: g.strike, call: g.callGex, put: g.putGex }))
      : (chosen?.strikes ?? []).map((s) => ({
          strike: s.strike,
          call: s.callGex ?? 0,
          put: s.putGex ?? 0,
        }));
  const ivHistory = (history?.points ?? []).map((p, i) => ({
    x: i,
    y: p.iv30,
    light: p.source === 'rebuilt',
    label: p.date,
  }));

  return (
    <div className="space-y-6">
      <dl
        className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 lg:grid-cols-5"
        data-testid="options-figures"
      >
        {FIGURE_ROW.map((f) => {
          const detail = figureDetail(f, view.values);
          return (
            <div key={f} title={optionFigureHelp(f)}>
              <dt className="text-xs text-ink-muted">{optionFigureLabel(f)}</dt>
              <dd className="text-content-strong">
                {formatOptionFigure(f, view.values[f])}
                {detail && (
                  <span className="ml-1 text-xs font-normal text-ink-muted">({detail})</span>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
      {view.values.iv_rank_252d == null && (
        <p className="text-xs text-ink-muted">
          IV rank and percentile need 120 recorded days of IV30
          {view.ivHistoryDays > 0 ? `; ${view.ivHistoryDays} so far` : ''}.
        </p>
      )}
      <details className="text-xs text-ink-muted">
        <summary className="cursor-pointer">What these figures mean</summary>
        <dl className="mt-2 space-y-1">
          {FIGURE_ROW.map((f) => (
            <div key={f}>
              <dt className="inline font-medium text-ink">{optionFigureLabel(f)}: </dt>
              <dd className="inline">{optionFigureHelp(f)}</dd>
            </div>
          ))}
        </dl>
      </details>

      <div className="flex flex-wrap items-end gap-4">
        <label className="text-sm">
          <span className="block text-xs font-medium text-ink-muted">Expiry</span>
          <select
            className="mt-1 rounded-md border border-line bg-surface px-2 py-1 text-sm"
            value={chosen?.expiry ?? ''}
            onChange={(e) => setExpiry(e.target.value)}
          >
            {view.expiries.map((e) => (
              <option key={e.expiry} value={e.expiry}>
                {formatExpiry(e.expiry, e.daysToExpiry)}
              </option>
            ))}
          </select>
        </label>
        {chosen && (
          <p className="pb-1 text-sm text-ink-muted tabular-nums">
            ATM IV {formatPct(chosen.atmIv)} · 25-delta put {formatPct(chosen.putIv25d)} · call{' '}
            {formatPct(chosen.callIv25d)}
          </p>
        )}
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <MiniLine
          title={`IV smile, ${chosen?.expiry ?? ''}`}
          points={smile}
          formatY={(v) => formatPct(v)}
          xLabel="Strike"
          yLabel="Implied volatility"
          marker={{ x: view.underlyingPrice, label: 'Price' }}
        />
        <MiniLine
          title="Term structure (ATM IV by expiry)"
          points={term}
          formatY={(v) => formatPct(v)}
          xLabel="Days to expiry"
          yLabel="ATM implied volatility"
        />
      </div>

      <div className="space-y-2">
        <div role="group" aria-label="Strikes from" className="flex items-center gap-2 text-xs">
          <span className="font-medium text-ink-muted">Open interest and gamma for</span>
          {(
            [
              ['expiry', 'this expiry'],
              ['all', 'all expiries'],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              aria-pressed={scope === v}
              onClick={() => setScope(v)}
              className={cx(
                'rounded border border-line px-2 py-0.5',
                scope === v ? 'bg-surface-2 font-semibold' : 'text-ink-muted',
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="grid gap-6 lg:grid-cols-2">
          <StrikeBars
            title="Open interest by strike"
            bars={oi}
            price={view.underlyingPrice}
            format={(v) => compact.format(v)}
          />
          <StrikeBars
            title="Gamma exposure by strike ($ per 1% move)"
            bars={gex}
            price={view.underlyingPrice}
            format={(v) => compactUsd.format(v)}
            net
          />
        </div>
        <p className="text-xs text-ink-muted">
          Gamma exposure assumes dealers are short every put and long every call, which nobody can
          check: a positioning gauge, not a measured dealer book.
        </p>
      </div>

      {history?.recorded ? (
        <MiniLine
          title="IV30, recorded each day"
          points={ivHistory}
          formatY={(v) => formatPct(v)}
          xLabel="Day"
          yLabel="IV30"
          legend={
            ivHistory.some((p) => p.light) ? (
              <p className="text-xs text-ink-muted">
                Lighter dashed line: history rebuilt from option closing prices (approximate).
              </p>
            ) : undefined
          }
        />
      ) : (
        history && (
          <p className="text-sm text-ink-muted">
            {view.symbol} isn’t in the daily recording yet, so there is no IV history or IV rank. It
            joins when a strategy uses it.
          </p>
        )
      )}

      {chosen && (
        // The chain table lives in the Option chain tool now (N563), opened on this expiry.
        <p className="text-sm">
          <Link
            href={`/research/options?instrument=${encodeURIComponent(instrumentId)}&expiry=${chosen.expiry}`}
            className="text-accent hover:underline"
          >
            Open the {view.symbol} option chain for {chosen.expiry} →
          </Link>
        </p>
      )}
    </div>
  );
}
