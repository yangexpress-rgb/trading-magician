'use client';

import { formatDateTime, type DisplayPreferences, type StripRow } from '@tm/domain';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useDisplayPrefs } from '@/components/display-prefs';
import { usePhone } from '@/lib/phone';

/**
 * SPX and NDX, their ETFs SPY and QQQ at real-time prices (N700), then the
 * VIX and CNN's Fear & Greed (N694), outside the
 * Sentiment tab (N688, Yong 2026-12-10): a block at
 * the top of the phone's Home and a banner in the desktop sidebar's free
 * space. Same rows as the indices strip (N524, N687): "≈" marks a live
 * estimate from SPY/QQQ, otherwise the last close, each with its time. Read
 * every 5 seconds (Yong 2026-12-10) while the window is visible; a tap opens Research › Sentiment, or Price charts from the
 * SPY and QQQ rows (N799).
 */

const POLL_MS = 5_000;

/** The strip's rows from the server, read every 5 seconds while the window is visible. */
export function useIndexRows(): StripRow[] | null {
  const [rows, setRows] = useState<StripRow[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const res = await fetch('/api/v1/research/index-strip', { cache: 'no-store' });
        if (!res.ok) return;
        const body = (await res.json()) as { rows: StripRow[] };
        if (!cancelled) setRows(body.rows);
      } catch {
        // Keep the last rows; the next read tries again.
      }
    };
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    const onVisible = () => void load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);
  return rows;
}

/** F&G is a 0–100 score, shown whole; the indices with two decimals. */
const level = (row: StripRow, locale: string) => {
  if (row.last === null) return '—';
  const digits = row.symbol === 'F&G' ? 0 : 2;
  const estimated = row.state === 'live' || row.state === 'estimate_close';
  return `${estimated && !row.etf ? '≈ ' : ''}${row.last.toLocaleString(locale, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
};

const pct = (v: number | null, locale: string) =>
  v === null
    ? ''
    : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toLocaleString(locale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}%`;

const tone = (v: number | null) => (v === null || v === 0 ? '' : v > 0 ? 'text-ok' : 'text-danger');

/** The row's time, short: "Estimate from SPY · 1:32:15 PM", "Close · Dec 9". */
export function tickerAsOf(row: StripRow, prefs: DisplayPreferences): string {
  const clock = (iso: string, seconds = false) =>
    formatDateTime(iso, prefs, {
      hour: 'numeric',
      minute: '2-digit',
      ...(seconds ? { second: '2-digit' } : {}),
    });
  if (row.etf && row.at)
    return row.state === 'live'
      ? `Real time · ${clock(row.at, true)}`
      : row.post
        ? `Post · ${clock(row.at, true)}`
        : row.pre
          ? `Pre · ${clock(row.at, true)}`
          : `Last · ${formatDateTime(row.at, prefs, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  if (row.state === 'live' && row.at)
    return `Estimate from ${row.proxy ?? 'ETF'} · ${clock(row.at, true)}`;
  if (row.state === 'estimate_close' && row.at)
    return row.afterHours
      ? `After hours est. · ${clock(row.at, true)}`
      : `Est. close · ${formatDateTime(row.at, prefs, { month: 'short', day: 'numeric' })}`;
  if (!row.date) return 'No data yet';
  const day = formatDateTime(
    `${row.date}T12:00:00Z`,
    { ...prefs, timeZone: 'UTC' },
    { month: 'short', day: 'numeric' },
  );
  if (row.symbol === 'F&G') return `Daily score · ${day}`;
  return row.state === 'unavailable' ? `Last close · ${day}` : `Close · ${day}`;
}

/**
 * SPX, NDX (live estimates), their ETFs SPY and QQQ at real-time prices
 * (N700), then VIX and Fear & Greed (N694). On the phone's two-column grid
 * that is one pair per row.
 */
const TICKER_SYMBOLS = ['SPX', 'NDX', 'SPY', 'QQQ', 'VIX', 'F&G'];
const shownRows = (rows: StripRow[] | null) =>
  rows
    ?.filter((r) => TICKER_SYMBOLS.includes(r.symbol))
    .sort((a, b) => TICKER_SYMBOLS.indexOf(a.symbol) - TICKER_SYMBOLS.indexOf(b.symbol)) ?? null;

/**
 * The ETF rows open their own Price chart, in the desktop sidebar and on the
 * phone's Home (N799, Yong 2026-12-22); the index, VIX and Fear & Greed rows
 * open Sentiment as before.
 */
const CHART_ROWS = ['SPY', 'QQQ'];
export const rowChartHref = (symbol: string): string | null =>
  CHART_ROWS.includes(symbol) ? `/research?symbol=${encodeURIComponent(symbol)}` : null;

/** Desktop: a small banner in the sidebar's free space; not rendered on phones. */
export function SidebarIndexBanner() {
  return usePhone() ? null : <SidebarBanner />;
}

function SidebarBanner() {
  const prefs = useDisplayPrefs();
  const rows = shownRows(useIndexRows());
  if (!rows?.length) return null;
  return (
    <div
      className="mx-2 mt-2 divide-y divide-line rounded-md border border-line px-3 py-2.5 text-xs"
      data-testid="sidebar-indices"
    >
      {rows.map((r) => {
        const chart = rowChartHref(r.symbol);
        return (
          <div key={r.symbol} className="pb-2 pt-[7px] first:pt-0 last:pb-0" data-symbol={r.symbol}>
            <Link
              href={chart ?? '/research/sentiment'}
              className="-mx-1.5 block rounded px-1.5 hover:bg-surface-2"
              title={chart ? `Open ${r.symbol} in Price charts` : 'Open Sentiment'}
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-semibold text-ink">{r.symbol}</span>
                <span className="text-ink tabular-nums">{level(r, prefs.locale)}</span>
              </div>
              <div className="flex items-baseline justify-between gap-2 text-ink-muted">
                <span className="truncate">{tickerAsOf(r, prefs)}</span>
                <span className={`shrink-0 text-sm font-bold tabular-nums ${tone(r.changePct)}`}>
                  {pct(r.changePct, prefs.locale)}
                </span>
              </div>
            </Link>
          </div>
        );
      })}
    </div>
  );
}

/** Phone Home: a block of its own at the top. */
export function HomeIndexBlock() {
  const prefs = useDisplayPrefs();
  const rows = shownRows(useIndexRows());
  if (!rows?.length) return null;
  return (
    <section aria-labelledby="home-indices" data-phone>
      <h2 id="home-indices" className="sr-only">
        Indices
      </h2>
      <div className="grid grid-cols-2 gap-3" data-testid="home-indices">
        {rows.map((r) => (
          <Link
            key={r.symbol}
            href={rowChartHref(r.symbol) ?? '/research/sentiment'}
            className="block rounded-md border border-line bg-surface p-3"
            data-symbol={r.symbol}
          >
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-sm font-semibold">{r.symbol}</span>
              <span className={`text-xs tabular-nums ${tone(r.changePct)}`}>
                {pct(r.changePct, prefs.locale)}
              </span>
            </div>
            <p className="mt-1 text-lg font-semibold tabular-nums">{level(r, prefs.locale)}</p>
            <p className="mt-0.5 text-xs text-ink-muted">{tickerAsOf(r, prefs)}</p>
          </Link>
        ))}
      </div>
    </section>
  );
}
