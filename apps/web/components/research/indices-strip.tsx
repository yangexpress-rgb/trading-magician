'use client';

import { formatDateTime, type DisplayPreferences, type StripRow } from '@tm/domain';
import { Card } from '@tm/ui';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { usePhone } from '@/lib/phone';

/**
 * The indices strip (index brief v0.1 as reviewed, N524, ADR 0146): SPX, NDX
 * and the VIX, top of the Sentiment tab. Every figure carries its time or
 * date: "15-min delayed · 3:00 PM" for Cboe's delayed quote, "Close · Tue Dec
 * 1" for a daily figure, "Quotes unavailable — last close shown" in the
 * session without a fresh quote. Words that differ from the mood chart's
 * Behind and Too old on purpose. No volume: Cboe writes 0 for every index.
 * On phones each index is a card of its own, fitting the screen's width (N554);
 * only one of the two layouts is ever rendered.
 *
 * In the session SPX and NDX show a live estimate from SPY and QQQ (N687, ADR
 * 0190): "≈" before the value, "Live est. from SPY · 10:32:15 AM" as its time,
 * and Cboe's official 15-min delayed value under it. The page re-reads every
 * 15 seconds while a row is live or delayed and the tab is visible.
 */

/** The estimate's accuracy so far, per index (N687). */
export interface EstimateAccuracy {
  symbol: string;
  proxy: string;
  date: string;
  n: number;
  meanAbsPct: number;
  maxAbsPct: number;
}

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

const level = (v: number | null, locale: string) =>
  v === null
    ? '—'
    : v.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const signed = (v: number | null, locale: string, suffix = '') =>
  v === null
    ? '—'
    : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toLocaleString(locale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}${suffix}`;

/** Under a live estimate: Cboe's official delayed value and its time. */
function officialLine(row: StripRow, prefs: DisplayPreferences): string | null {
  if (row.state !== 'live') return null;
  if (!row.official) return 'Official 15-min delayed: not in yet';
  return `Official ${level(row.official.last, prefs.locale)} · 15-min delayed ${formatDateTime(
    row.official.at,
    prefs,
    { hour: 'numeric', minute: '2-digit' },
  )}`;
}

const shown = (row: StripRow, locale: string) =>
  `${row.state === 'live' ? '≈ ' : ''}${level(row.last, locale)}`;

const tone = (v: number | null) => (v === null || v === 0 ? '' : v > 0 ? 'text-ok' : 'text-danger');

function asOf(row: StripRow, prefs: DisplayPreferences): string {
  if (row.state === 'live' && row.at)
    return `Live est. from ${row.proxy ?? 'ETF'} · ${formatDateTime(row.at, prefs, {
      hour: 'numeric',
      minute: '2-digit',
      second: '2-digit',
    })}`;
  if (row.state === 'delayed' && row.at)
    return `15-min delayed · ${formatDateTime(row.at, prefs, { hour: 'numeric', minute: '2-digit' })}`;
  if (!row.date) return 'No data yet';
  const day = formatDateTime(
    `${row.date}T12:00:00Z`,
    { ...prefs, timeZone: 'UTC' },
    {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    },
  );
  return row.state === 'unavailable'
    ? `Quotes unavailable — last close shown · ${day}`
    : `Close · ${day}`;
}

function Range({
  low,
  high,
  locale,
  note,
}: {
  low: number | null;
  high: number | null;
  locale: string;
  note?: string | null;
}) {
  if (low === null || high === null)
    return <span title={note ?? undefined}>{note ? `— (${note})` : '—'}</span>;
  return (
    <span className="whitespace-nowrap">
      {level(low, locale)} – {level(high, locale)}
    </span>
  );
}

/**
 * The 52-week range as CNBC draws it (N549): low and high above a bar, green
 * from the low to the last value and red from there to the high, with a
 * marker under the last value.
 */
function RangeBar({
  low,
  high,
  last,
  locale,
  closes,
  wide = false,
}: {
  low: number | null;
  high: number | null;
  last: number | null;
  locale: string;
  closes: boolean;
  wide?: boolean;
}) {
  if (low === null || high === null) return <span>—</span>;
  const at =
    last === null || high <= low ? null : Math.min(1, Math.max(0, (last - low) / (high - low)));
  const pct = at === null ? null : `${(at * 100).toFixed(1)}%`;
  return (
    <div
      className={wide ? 'w-full' : 'w-44 min-w-[9rem]'}
      data-testid="range-52"
      data-at={at?.toFixed(3) ?? ''}
    >
      <div className="flex justify-between text-xs">
        <span>{level(low, locale)}</span>
        <span>
          {level(high, locale)}
          {closes && <span className="text-ink-muted">*</span>}
        </span>
      </div>
      <div className="relative mt-0.5 h-3" aria-hidden>
        <div className="flex h-1 overflow-hidden rounded-sm">
          {pct === null ? (
            <div className="h-full w-full bg-line" />
          ) : (
            <>
              <div className="h-full bg-ok" style={{ width: pct }} />
              <div className="h-full flex-1 bg-danger" />
            </>
          )}
        </div>
        {pct !== null && (
          <span
            className="absolute top-1 -translate-x-1/2 text-[0.6rem] leading-none"
            style={{ left: pct }}
          >
            ▲
          </span>
        )}
      </div>
    </div>
  );
}

export function IndicesStrip({
  rows,
  prefs,
  attribution,
  accuracy = [],
}: {
  rows: StripRow[];
  prefs: DisplayPreferences;
  attribution: string;
  accuracy?: EstimateAccuracy[];
}) {
  const phone = usePhone();
  const router = useRouter();
  const moving = rows.some((r) => r.state === 'live' || r.state === 'delayed');
  useEffect(() => {
    if (!moving) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') router.refresh();
    }, 15_000);
    return () => clearInterval(timer);
  }, [moving, router]);
  const live = rows.some((r) => r.state === 'live');
  const closesOnly = rows.some((r) => r.basis52 === 'closes');
  return (
    <Card>
      <h2 className="text-sm font-medium text-ink-muted">Indices</h2>
      {phone ? (
        <IndexCards rows={rows} prefs={prefs} />
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[40rem] text-sm" data-testid="indices-strip">
            <thead>
              <tr className="text-left text-xs text-ink-muted">
                <th className="py-1 pr-3 font-medium">Index</th>
                <th className="py-1 pr-3 text-right font-medium">Last</th>
                <th className="py-1 pr-3 text-right font-medium">Chg</th>
                <th className="py-1 pr-3 text-right font-medium">Chg %</th>
                <th className="py-1 pr-3 text-right font-medium">Day range</th>
                <th className="py-1 pr-3 font-medium">52-wk range</th>
                <th className="py-1 font-medium">As of</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.symbol} className="border-t border-line" data-symbol={r.symbol}>
                  <td className="py-2 pr-3">
                    <span className="font-semibold">{r.symbol}</span>
                    <span className="ml-2 hidden text-xs text-ink-muted sm:inline">{r.name}</span>
                  </td>
                  <td
                    className="py-2 pr-3 text-right font-semibold tabular-nums"
                    data-testid="strip-last"
                  >
                    {shown(r, prefs.locale)}
                  </td>
                  <td className={cx('py-2 pr-3 text-right tabular-nums', tone(r.change))}>
                    {signed(r.change, prefs.locale)}
                  </td>
                  <td className={cx('py-2 pr-3 text-right tabular-nums', tone(r.changePct))}>
                    {signed(r.changePct, prefs.locale, '%')}
                  </td>
                  <td className="py-2 pr-3 text-right tabular-nums">
                    <Range
                      low={r.dayLow}
                      high={r.dayHigh}
                      locale={prefs.locale}
                      note={r.dayRangeNote}
                    />
                  </td>
                  <td className="py-2 pr-3 tabular-nums">
                    <RangeBar
                      low={r.low52}
                      high={r.high52}
                      last={r.last}
                      locale={prefs.locale}
                      closes={r.basis52 === 'closes'}
                    />
                  </td>
                  <td
                    className={cx(
                      'py-2 text-xs whitespace-nowrap',
                      r.state === 'unavailable' ? 'text-warn' : 'text-ink-muted',
                    )}
                    data-testid="strip-as-of"
                  >
                    {asOf(r, prefs)}
                    {officialLine(r, prefs) && (
                      <div data-testid="strip-official">{officialLine(r, prefs)}</div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-3 text-xs text-ink-muted">
        {closesOnly &&
          '* From daily closes, with today’s delayed high and low once quotes are in. '}
        {live &&
          'Live values marked ≈ are estimates: the ETF’s real-time price (SIP) times the index’s last close over the ETF’s close that day; they can differ from the official index by a few points. '}
        {accuracy.map((a) => (
          <span key={a.symbol} data-testid="strip-accuracy">
            {a.symbol} est. vs official on {a.date}: average gap {a.meanAbsPct.toFixed(3)}%, largest{' '}
            {a.maxAbsPct.toFixed(3)}% ({a.n} readings).{' '}
          </span>
        ))}
        Indices can&rsquo;t be traded. Strategies read their daily closes, never these quotes. No
        volume: no free source publishes index volume. Staging and personal research only.{' '}
        {attribution}
      </p>
    </Card>
  );
}

/** One card per index on phones (N554): name, last and change on top, then the ranges and time. */
function IndexCards({ rows, prefs }: { rows: StripRow[]; prefs: DisplayPreferences }) {
  return (
    <ul className="mt-3 space-y-3" data-testid="indices-strip" data-layout="cards">
      {rows.map((r) => (
        <li
          key={r.symbol}
          className="rounded-md border border-line p-3 text-sm"
          data-symbol={r.symbol}
        >
          <div className="flex items-baseline justify-between gap-3">
            <div className="min-w-0">
              <span className="font-semibold">{r.symbol}</span>
              <span className="ml-2 text-xs text-ink-muted">{r.name}</span>
            </div>
            <span className="text-lg font-semibold tabular-nums" data-testid="strip-last">
              {shown(r, prefs.locale)}
            </span>
          </div>
          <div className="mt-0.5 flex justify-end gap-3 tabular-nums">
            <span className={tone(r.change)}>{signed(r.change, prefs.locale)}</span>
            <span className={tone(r.changePct)}>{signed(r.changePct, prefs.locale, '%')}</span>
          </div>
          <dl className="mt-2 space-y-2">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-xs text-ink-muted">Day range</dt>
              <dd className="text-right tabular-nums">
                <Range
                  low={r.dayLow}
                  high={r.dayHigh}
                  locale={prefs.locale}
                  note={r.dayRangeNote}
                />
              </dd>
            </div>
            <div>
              <dt className="text-xs text-ink-muted">52-wk range</dt>
              <dd className="mt-1 tabular-nums">
                <RangeBar
                  low={r.low52}
                  high={r.high52}
                  last={r.last}
                  locale={prefs.locale}
                  closes={r.basis52 === 'closes'}
                  wide
                />
              </dd>
            </div>
          </dl>
          <p
            className={cx(
              'mt-2 text-xs',
              r.state === 'unavailable' ? 'text-warn' : 'text-ink-muted',
            )}
            data-testid="strip-as-of"
          >
            {asOf(r, prefs)}
            {officialLine(r, prefs) && (
              <span className="block" data-testid="strip-official">
                {officialLine(r, prefs)}
              </span>
            )}
          </p>
        </li>
      ))}
    </ul>
  );
}
