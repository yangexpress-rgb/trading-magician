'use client';

import type { InstrumentLookupDto } from '@tm/contracts';
import {
  formatDateTime,
  FNG_INDICATORS,
  FNG_PUBLISH_AT,
  fngRatingOf,
  type DisplayPreferences,
  type FngComponent,
  type FngComponentKey,
  type FngReading,
} from '@tm/domain';
import { Button, Card, cx } from '@tm/ui';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { apiClient } from '@/lib/api-client';

export type SentimentComponents = Partial<Record<FngComponentKey, FngComponent>>;

export interface SentimentData {
  reading: (FngReading & { fetchedAt: string }) | null;
  /** Stored days, oldest first: [date, score]. */
  history: [string, number][];
  latestDay: {
    date: string;
    score: number;
    rating: string;
    components: SentimentComponents | null;
  } | null;
  /** The first day stored with component scores (they come from polls only). */
  componentsSince: string | null;
  stale: boolean;
  health: {
    pollStatus: string | null;
    lastPollAt: string | null;
    lastOkAt: string | null;
    lastError: string | null;
    backfillNote: string | null;
    backfillStatus: string | null;
  };
  attribution: string;
  /** This person's FNG and SPY instruments, when Price charts already knows them. */
  chart: { fngId: string | null; spyId: string | null };
}

/** The standard bands (brief v0.2 §6), low to high, with a colour token each. */
const BANDS = [
  { from: 0, to: 25, label: 'Extreme fear', color: 'var(--tm-danger)' },
  { from: 25, to: 45, label: 'Fear', color: 'var(--tm-warn)' },
  { from: 45, to: 55, label: 'Neutral', color: 'var(--tm-ink-muted)' },
  { from: 55, to: 75, label: 'Greed', color: 'var(--tm-info)' },
  { from: 75, to: 100, label: 'Extreme greed', color: 'var(--tm-ok)' },
] as const;

const bandOf = (score: number) =>
  BANDS.find((b) => score < b.to) ?? (BANDS[BANDS.length - 1] as (typeof BANDS)[number]);

const word = (rating: string) => rating.charAt(0).toUpperCase() + rating.slice(1);
const num = (v: number) => (Math.round(v * 10) / 10).toFixed(1);
const shortDate = (date: string, prefs: DisplayPreferences) =>
  formatDateTime(
    `${date}T12:00:00Z`,
    { ...prefs, timeZone: 'UTC' },
    {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    },
  );

export function SentimentView({ data, prefs }: { data: SentimentData; prefs: DisplayPreferences }) {
  const r = data.reading;
  if (!r) {
    return (
      <Card>
        <h2 className="text-lg font-semibold">CNN Fear &amp; Greed Index</h2>
        <p className="mt-2 text-sm text-ink-muted">
          No values stored yet. The app loads about five years of history the first time it reaches
          CNN, then adds each trading day at {FNG_PUBLISH_AT} New York.
          {data.health.lastError ? ` The last try failed: ${data.health.lastError}` : ''}
        </p>
        <p className="mt-4 text-xs text-ink-muted">{data.attribution}</p>
      </Card>
    );
  }
  return (
    <div className="space-y-6">
      <Card>
        <div className="flex flex-wrap items-center gap-8">
          <Gauge score={r.score} />
          <div>
            <h2 className="text-sm font-medium text-ink-muted">CNN Fear &amp; Greed Index</h2>
            <p className="mt-1 flex items-baseline gap-3">
              <span className="text-5xl font-semibold tabular-nums" data-testid="fng-score">
                {Math.round(r.score)}
              </span>
              <span className="text-xl font-semibold" style={{ color: bandOf(r.score).color }}>
                {word(r.rating)}
              </span>
            </p>
            <p className="mt-2 text-sm text-ink-muted">
              As of {formatDateTime(r.at, prefs)}
              {data.stale && (
                <span
                  className="ml-2 rounded bg-warn-soft px-1.5 py-0.5 text-xs font-medium text-warn"
                  title="The newest stored day is older than the last trading day that should be in by now."
                >
                  Stale
                </span>
              )}
            </p>
          </div>
        </div>
        <dl className="mt-6 grid grid-cols-2 gap-4 sm:grid-cols-4">
          {(
            [
              ['Previous close', r.previousClose],
              ['1 week ago', r.previous1Week],
              ['1 month ago', r.previous1Month],
              ['1 year ago', r.previous1Year],
            ] as const
          ).map(([label, v]) => (
            <div key={label} className="rounded-md border border-line p-3">
              <dt className="text-xs text-ink-muted">{label}</dt>
              <dd className="mt-1 flex items-baseline gap-2">
                <span className="text-lg font-semibold tabular-nums">{Math.round(v)}</span>
                <span className="text-sm" style={{ color: bandOf(v).color }}>
                  {word(fngRatingOf(v))}
                </span>
              </dd>
            </div>
          ))}
        </dl>
        <p className="mt-4 text-xs text-ink-muted">{data.attribution}</p>
      </Card>

      <History history={data.history} prefs={prefs} chart={data.chart} />

      <Card>
        <h2 className="text-base font-semibold">What goes into it</h2>
        {data.latestDay?.components ? (
          <>
            <p className="mt-1 text-sm text-ink-muted">
              The seven indicators CNN averages, as of {shortDate(data.latestDay.date, prefs)}.
              {data.componentsSince &&
                ` Components since ${shortDate(data.componentsSince, prefs)}: CNN's history has the raw inputs only, so the app keeps each day's scores from its own evening poll.`}
            </p>
            <ul className="mt-4 divide-y divide-line">
              {FNG_INDICATORS.map((ind) => {
                const c = data.latestDay?.components?.[ind.key];
                return (
                  <li key={ind.key} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
                    <span className="w-48 font-medium">{ind.label}</span>
                    <span className="min-w-[8rem] flex-1 text-sm text-ink-muted">{ind.what}</span>
                    {c ? (
                      <span className="flex items-baseline gap-2">
                        <span className="tabular-nums font-semibold">{num(c.score)}</span>
                        <span className="text-sm" style={{ color: bandOf(c.score).color }}>
                          {word(c.rating)}
                        </span>
                      </span>
                    ) : (
                      <span className="text-sm text-ink-muted">—</span>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        ) : (
          <p className="mt-1 text-sm text-ink-muted">
            Component scores appear after the app&rsquo;s first evening poll ({FNG_PUBLISH_AT} New
            York on a trading day): CNN&rsquo;s history holds their raw inputs, not their scores.
          </p>
        )}
      </Card>

      <details className="rounded-lg border border-line bg-surface p-5 text-sm">
        <summary className="cursor-pointer font-medium">Where the values come from</summary>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-ink-muted">
          <li>
            The app reads CNN once each trading evening at {FNG_PUBLISH_AT} New York and stores that
            day&rsquo;s final score. A strategy reading FNG before then sees the day before, in back
            tests and live alike. A value more than 3 trading days old reads as unknown.
          </li>
          <li>
            History is CNN&rsquo;s values as currently published, not as first seen at the time. A
            stored day is never changed by a later read.
          </li>
          <li>
            Last poll:{' '}
            {data.health.lastPollAt ? formatDateTime(data.health.lastPollAt, prefs) : 'not yet'}
            {data.health.pollStatus ? ` (${data.health.pollStatus})` : ''}
            {data.health.lastError ? `: ${data.health.lastError}` : ''}
          </li>
          {data.health.backfillNote && <li>History loaded {data.health.backfillNote}.</li>}
          <li>
            CNN publishes no API: the endpoint is unofficial and its terms have not been read for
            this use, so FNG is for research on staging only for now.
          </li>
        </ul>
      </details>
    </div>
  );
}

/** A half-circle gauge from 0 to 100 with the five bands and a needle. */
function Gauge({ score }: { score: number }) {
  const cx0 = 100;
  const cy0 = 100;
  const R = 80;
  const point = (v: number, r: number) => {
    const a = Math.PI * (1 - v / 100);
    return [cx0 + r * Math.cos(a), cy0 - r * Math.sin(a)] as const;
  };
  const arc = (from: number, to: number) => {
    const [x1, y1] = point(from, R);
    const [x2, y2] = point(to, R);
    return `M ${x1} ${y1} A ${R} ${R} 0 0 1 ${x2} ${y2}`;
  };
  const [nx, ny] = point(Math.min(100, Math.max(0, score)), R - 18);
  return (
    <svg
      viewBox="0 0 200 112"
      className="h-28 w-52"
      role="img"
      aria-label={`Fear and Greed gauge at ${Math.round(score)} of 100`}
    >
      {BANDS.map((b) => (
        <path
          key={b.label}
          d={arc(b.from + 0.6, b.to - 0.6)}
          stroke={b.color}
          strokeWidth={14}
          fill="none"
          opacity={score >= b.from && score < b.to + (b.to === 100 ? 1 : 0) ? 1 : 0.35}
        />
      ))}
      <line
        x1={cx0}
        y1={cy0}
        x2={nx}
        y2={ny}
        stroke="var(--tm-ink)"
        strokeWidth={3}
        strokeLinecap="round"
      />
      <circle cx={cx0} cy={cy0} r={5} fill="var(--tm-ink)" />
      <text x={14} y={110} fontSize={9} fill="var(--tm-ink-muted)">
        0
      </text>
      <text x={178} y={110} fontSize={9} fill="var(--tm-ink-muted)">
        100
      </text>
    </svg>
  );
}

const RANGES = [
  { id: '1m', label: '1M', days: 31 },
  { id: '6m', label: '6M', days: 183 },
  { id: '1y', label: '1Y', days: 366 },
  { id: 'all', label: 'All', days: Infinity },
] as const;

function History({
  history,
  prefs,
  chart,
}: {
  history: [string, number][];
  prefs: DisplayPreferences;
  chart: SentimentData['chart'];
}) {
  const [range, setRange] = useState<(typeof RANGES)[number]['id']>('1y');
  const [hover, setHover] = useState<number | null>(null);
  const shown = useMemo(() => {
    const last = history.at(-1)?.[0];
    if (!last) return [];
    const days = RANGES.find((x) => x.id === range)?.days ?? Infinity;
    if (!Number.isFinite(days)) return history;
    const from = new Date(Date.parse(`${last}T12:00:00Z`) - days * 86_400_000)
      .toISOString()
      .slice(0, 10);
    return history.filter(([d]) => d >= from);
  }, [history, range]);
  const W = 720;
  const H = 220;
  const pad = { l: 32, r: 8, t: 8, b: 22 };
  const x = (i: number) => pad.l + (i / Math.max(1, shown.length - 1)) * (W - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - v / 100) * (H - pad.t - pad.b);
  const path = shown
    .map(([, v], i) => `${i ? 'L' : 'M'} ${x(i).toFixed(1)} ${y(v).toFixed(1)}`)
    .join(' ');
  const ticks = shown.length
    ? [0, Math.floor((shown.length - 1) / 2), shown.length - 1].map((i) => ({
        i,
        label: shortDate((shown[i] as [string, number])[0], prefs),
      }))
    : [];
  const h = hover !== null ? shown[hover] : undefined;
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">History</h2>
        <div className="flex items-center gap-1" role="group" aria-label="Range">
          {RANGES.map((x0) => (
            <button
              key={x0.id}
              type="button"
              aria-pressed={range === x0.id}
              onClick={() => setRange(x0.id)}
              className={cx(
                'rounded px-2 py-1 text-sm',
                range === x0.id ? 'bg-accent text-accent-ink' : 'text-ink-muted hover:text-ink',
              )}
            >
              {x0.label}
            </button>
          ))}
        </div>
      </div>
      <p className="mt-1 h-5 text-sm text-ink-muted" aria-live="polite">
        {h
          ? `${shortDate(h[0], prefs)}: ${num(h[1])} (${word(fngRatingOf(h[1]))})`
          : `${shown.length} trading days. Values as currently published by CNN.`}
      </p>
      {shown.length > 1 ? (
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="mt-2 w-full"
          role="img"
          aria-label="Fear and Greed Index history"
          onMouseLeave={() => setHover(null)}
          onMouseMove={(e) => {
            const box = e.currentTarget.getBoundingClientRect();
            const px = ((e.clientX - box.left) / box.width) * W;
            const i = Math.round(((px - pad.l) / (W - pad.l - pad.r)) * (shown.length - 1));
            setHover(Math.min(shown.length - 1, Math.max(0, i)));
          }}
        >
          {[25, 45, 55, 75].map((v) => (
            <line
              key={v}
              x1={pad.l}
              x2={W - pad.r}
              y1={y(v)}
              y2={y(v)}
              stroke="var(--tm-line)"
              strokeDasharray="3 3"
            />
          ))}
          {[0, 25, 50, 75, 100].map((v) => (
            <text
              key={v}
              x={pad.l - 6}
              y={y(v) + 3}
              fontSize={10}
              textAnchor="end"
              fill="var(--tm-ink-muted)"
            >
              {v}
            </text>
          ))}
          <path d={path} fill="none" stroke="var(--tm-accent)" strokeWidth={1.6} />
          {h && hover !== null && (
            <>
              <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={H - pad.b} stroke="var(--tm-line)" />
              <circle cx={x(hover)} cy={y(h[1])} r={3.5} fill="var(--tm-accent)" />
            </>
          )}
          {ticks.map((t, k) => (
            <text
              key={t.i}
              x={x(t.i)}
              y={H - 6}
              fontSize={10}
              textAnchor={k === 0 ? 'start' : k === ticks.length - 1 ? 'end' : 'middle'}
              fill="var(--tm-ink-muted)"
            >
              {t.label}
            </text>
          ))}
        </svg>
      ) : (
        <p className="mt-4 text-sm text-ink-muted">Not enough stored days to draw yet.</p>
      )}
      <OpenInPriceCharts chart={chart} />
    </Card>
  );
}

/** Polls an instrument lookup until the worker settles it. */
async function findInstrument(symbol: string): Promise<string | null> {
  let l: InstrumentLookupDto = await apiClient.instruments.lookup({ symbol });
  const deadline = Date.now() + 30_000;
  while (l.status === 'pending' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 700));
    l = await apiClient.instruments.getLookup(l.id);
  }
  return l.status === 'found' ? (l.instrument?.id ?? null) : null;
}

/**
 * FNG with SPY compared on Price charts (brief v0.2 O4): looks the two up
 * first when this person has not charted them yet.
 */
function OpenInPriceCharts({ chart }: { chart: SentimentData['chart'] }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = async () => {
    setBusy(true);
    setError(null);
    try {
      const fng = chart.fngId ?? (await findInstrument('FNG'));
      if (!fng) throw new Error('FNG could not be found');
      const spy = chart.spyId ?? (await findInstrument('SPY'));
      const q = new URLSearchParams({ instrument: fng, range: '1y' });
      if (spy) q.set('compare', spy);
      router.push(`/research?${q.toString()}`);
    } catch {
      setError('Could not open Price charts. Search “FNG” there instead.');
      setBusy(false);
    }
  };
  return (
    <div className="mt-3 flex flex-wrap items-center gap-3">
      <Button variant="secondary" onClick={() => void open()} disabled={busy}>
        {busy ? 'Opening…' : 'Open in Price charts with SPY'}
      </Button>
      {error && <span className="text-sm text-danger">{error}</span>}
    </div>
  );
}
