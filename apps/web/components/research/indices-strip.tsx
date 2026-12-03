import { formatDateTime, type DisplayPreferences, type StripRow } from '@tm/domain';
import { Card } from '@tm/ui';

/**
 * The indices strip (index brief v0.1 as reviewed, N524, ADR 0146): SPX, NDX
 * and the VIX, top of the Sentiment tab. Every figure carries its time or
 * date: "15-min delayed · 3:00 PM" for Cboe's delayed quote, "Close · Tue Dec
 * 1" for a daily figure, "Quotes unavailable — last close shown" in the
 * session without a fresh quote. Words that differ from the mood chart's
 * Behind and Too old on purpose. No volume: Cboe writes 0 for every index.
 */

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

const tone = (v: number | null) => (v === null || v === 0 ? '' : v > 0 ? 'text-ok' : 'text-danger');

function asOf(row: StripRow, prefs: DisplayPreferences): string {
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
}: {
  low: number | null;
  high: number | null;
  last: number | null;
  locale: string;
  closes: boolean;
}) {
  if (low === null || high === null) return <span>—</span>;
  const at =
    last === null || high <= low ? null : Math.min(1, Math.max(0, (last - low) / (high - low)));
  const pct = at === null ? null : `${(at * 100).toFixed(1)}%`;
  return (
    <div className="w-44 min-w-[9rem]" data-testid="range-52" data-at={at?.toFixed(3) ?? ''}>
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
}: {
  rows: StripRow[];
  prefs: DisplayPreferences;
  attribution: string;
}) {
  const closesOnly = rows.some((r) => r.basis52 === 'closes');
  return (
    <Card>
      <h2 className="text-sm font-medium text-ink-muted">Indices</h2>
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
                <td className="py-2 pr-3 text-right font-semibold tabular-nums">
                  {level(r.last, prefs.locale)}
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
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-3 text-xs text-ink-muted">
        {closesOnly &&
          '* From daily closes, with today’s delayed high and low once quotes are in. '}
        Indices can&rsquo;t be traded. Strategies read their daily closes, never these quotes. No
        volume: no free source publishes index volume. Staging and personal research only.{' '}
        {attribution}
      </p>
    </Card>
  );
}
