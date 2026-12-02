'use client';

import type { InstrumentLookupDto } from '@tm/contracts';
import {
  FNG_PUBLISH_AT,
  formatDateTime,
  fngRatingOf,
  type DisplayPreferences,
  type FngFreshness,
} from '@tm/domain';
import { Card, cx } from '@tm/ui';
import { useEffect, useMemo, useState, type PointerEvent } from 'react';
import { apiClient } from '@/lib/api-client';
import { brokenPath, formatPercent } from '@/lib/chart-history';
import {
  areaPaths,
  DEFAULT_MOOD_RANGE,
  FNG_ZONES,
  MOOD_RANGES,
  moodDays,
  moodWindow,
  parseHidden,
  rebase,
  steppedPath,
  vixScale,
  zoneRuns,
  type MoodDay,
  type MoodRange,
  type MoodSeries,
} from '@/lib/mood-chart';
import { niceTicks, toBars, type Bar } from '@/lib/research-text';
import { loadChart } from './use-chart-history';

/**
 * The Sentiment tab's mood chart (brief v0.2, N505): SPY and QQQ as % change
 * from the first day both share, CNN's Fear & Greed as a stepped line on a
 * fixed 0 to 100 axis and as background zones, and the VIX in a bottom band
 * with its 20 and 30 lines. Finished daily bars only: today joins after the
 * close (prices, VIX) and after the evening poll (F&G).
 */

export interface MoodChartIds {
  spyId: string | null;
  qqqId: string | null;
  vixId: string | null;
}

/** Polls an instrument lookup until the worker settles it. */
export async function findInstrument(symbol: string): Promise<string | null> {
  let l: InstrumentLookupDto = await apiClient.instruments.lookup({ symbol });
  const deadline = Date.now() + 30_000;
  while (l.status === 'pending' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 700));
    l = await apiClient.instruments.getLookup(l.id);
  }
  return l.status === 'found' ? (l.instrument?.id ?? null) : null;
}

type SeriesKey = 'spyAdj' | 'spyRaw' | 'qqqAdj' | 'qqqRaw' | 'vix';
interface Loaded {
  bars: Bar[];
  source: string | null;
  error: string | null;
}
const SYMBOL: Record<SeriesKey, string> = {
  spyAdj: 'SPY',
  spyRaw: 'SPY',
  qqqAdj: 'QQQ',
  qqqRaw: 'QQQ',
  vix: 'VIX',
};

/** Five years of daily bars for each series, fetched once; ranges slice them. */
function useMoodSeries(ids: MoodChartIds) {
  const [series, setSeries] = useState<Partial<Record<SeriesKey, Loaded>>>({});
  useEffect(() => {
    let gone = false;
    const stale = () => gone;
    const idFor: Record<string, Promise<string | null>> = {};
    const resolve = (symbol: string, known: string | null) =>
      (idFor[symbol] ??= known ? Promise.resolve(known) : findInstrument(symbol));
    const one = async (key: SeriesKey) => {
      const symbol = SYMBOL[key];
      const known = symbol === 'SPY' ? ids.spyId : symbol === 'QQQ' ? ids.qqqId : ids.vixId;
      try {
        const id = await resolve(symbol, known);
        if (!id) throw new Error(`${symbol} could not be found`);
        const c = await loadChart(
          id,
          '1d',
          { range: '5y', end: null },
          stale,
          key === 'spyAdj' || key === 'qqqAdj' ? 'split_and_dividend' : 'split_only',
        );
        if (!c || gone) return;
        setSeries((s) => ({
          ...s,
          [key]: { bars: toBars(c.bars ?? []), source: c.source, error: null },
        }));
      } catch (e) {
        if (gone) return;
        const message = e instanceof Error ? e.message : 'could not be loaded';
        setSeries((s) => ({ ...s, [key]: { bars: [], source: null, error: message } }));
      }
    };
    for (const key of Object.keys(SYMBOL) as SeriesKey[]) void one(key);
    return () => {
      gone = true;
    };
  }, [ids.spyId, ids.qqqId, ids.vixId]);
  return series;
}

const HIDDEN_KEY = 'tm.sentiment.mood.hidden';

/** Legend toggles, remembered per browser like the app's other view choices. */
function useHidden() {
  const [hidden, setHidden] = useState<Set<MoodSeries>>(new Set());
  useEffect(() => {
    try {
      setHidden(parseHidden(window.localStorage.getItem(HIDDEN_KEY)));
    } catch {
      // Storage blocked: everything shows.
    }
  }, []);
  const toggle = (s: MoodSeries) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(s)) next.delete(s);
      else next.add(s);
      try {
        window.localStorage.setItem(HIDDEN_KEY, [...next].join(','));
      } catch {
        // Not remembered, still applied.
      }
      return next;
    });
  return { hidden, toggle };
}

const day = (date: string, prefs: DisplayPreferences, year = true) =>
  formatDateTime(
    `${date}T12:00:00Z`,
    { ...prefs, timeZone: 'UTC' },
    year ? { month: 'short', day: 'numeric', year: 'numeric' } : { month: 'short', day: 'numeric' },
  );
const word = (rating: string) => rating.charAt(0).toUpperCase() + rating.slice(1);
const level = (v: number) =>
  v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const COLOR = {
  spy: 'var(--tm-series-1)',
  qqq: 'var(--tm-paper)',
  fng: 'var(--tm-series-4)',
  vix: 'var(--tm-danger)',
  grey: 'var(--tm-ink-muted)',
} as const;

const LEGEND: { key: MoodSeries; label: string; color: string }[] = [
  { key: 'spy', label: 'SPY — S&P 500 ETF', color: COLOR.spy },
  { key: 'qqq', label: 'QQQ', color: COLOR.qqq },
  { key: 'fngLine', label: 'F&G line', color: COLOR.fng },
  { key: 'fngShade', label: 'F&G shading', color: 'var(--tm-series-2)' },
  { key: 'vix', label: 'VIX', color: COLOR.vix },
];

export function MoodChart({
  fng,
  ids,
  freshness,
  prefs,
}: {
  /** Stored F&G days, oldest first. */
  fng: readonly (readonly [string, number])[];
  ids: MoodChartIds;
  freshness: FngFreshness;
  prefs: DisplayPreferences;
}) {
  const series = useMoodSeries(ids);
  const { hidden, toggle } = useHidden();
  const [range, setRange] = useState<MoodRange>(DEFAULT_MOOD_RANGE);
  const [hover, setHover] = useState<number | null>(null);

  const all = useMemo(
    () =>
      moodDays({
        spyAdj: series.spyAdj?.bars ?? [],
        spyRaw: series.spyRaw?.bars ?? [],
        qqqAdj: series.qqqAdj?.bars ?? [],
        qqqRaw: series.qqqRaw?.bars ?? [],
        vix: series.vix?.bars ?? [],
        fng,
      }),
    [series, fng],
  );
  const days = useMemo(() => moodWindow(all, range), [all, range]);
  const pct = useMemo(() => rebase(days), [days]);
  const loading = (Object.keys(SYMBOL) as SeriesKey[]).some((k) => !series[k]);
  const errors = (['spyAdj', 'qqqAdj', 'vix'] as const)
    .map((k) => series[k]?.error && `${SYMBOL[k]}: ${series[k]?.error}`)
    .filter(Boolean);
  const greyed = freshness === 'too_old';
  const lastFng = fng.at(-1)?.[0];
  const lastPrice = [...all].reverse().find((d) => d.spy || d.qqq)?.date;

  // Geometry: prices and F&G share the upper area, the VIX band takes the bottom fifth.
  const W = 960;
  const H = 400;
  const pad = { l: 52, r: 40, t: 12, b: 26 };
  const plotBottom = H - pad.b;
  const bandTop = plotBottom - (plotBottom - pad.t) * 0.2;
  const upperBottom = bandTop - 10;
  const n = Math.max(1, days.length);
  const slot = (W - pad.l - pad.r) / n;
  const x = (i: number) => pad.l + (i + 0.5) * slot;

  const pctValues = [...pct.spy, ...pct.qqq].filter((v): v is number => v !== null);
  const ticks = niceTicks(Math.min(0, ...pctValues), Math.max(0, ...pctValues), 5);
  const pLo = ticks[0] ?? -1;
  const pHi = ticks.at(-1) ?? 1;
  const yPct = (v: number) => upperBottom - ((v - pLo) / (pHi - pLo || 1)) * (upperBottom - pad.t);
  const yFng = (v: number) => upperBottom - (v / 100) * (upperBottom - pad.t);
  const vs = vixScale(days.map((d) => d.vix));
  const yVix = (v: number) => plotBottom - ((v - vs.lo) / (vs.hi - vs.lo)) * (plotBottom - bandTop);

  const line = (values: readonly (number | null)[]) =>
    brokenPath(values.map((v, i) => (v === null ? null : ([x(i), yPct(v)] as const))));

  const xTicks =
    days.length > 1
      ? [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(f * (days.length - 1)))
      : days.length
        ? [0]
        : [];

  const onPointer = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * W;
    const i = Math.floor((px - pad.l) / slot);
    setHover(days.length ? Math.min(days.length - 1, Math.max(0, i)) : null);
  };

  const shown = hover ?? (days.length ? days.length - 1 : null);
  const d: MoodDay | undefined = shown !== null ? days[shown] : undefined;

  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">Market mood</h2>
          <p className="text-sm text-ink-muted" data-testid="mood-as-of">
            {lastPrice ? `Prices to ${day(lastPrice, prefs)} close` : 'Prices loading'}
            {' · '}
            {lastFng ? `F&G to ${day(lastFng, prefs)}` : 'No F&G stored yet'}
          </p>
        </div>
        <div className="flex items-center gap-1" role="group" aria-label="Range">
          {MOOD_RANGES.map((r) => (
            <button
              key={r.id}
              type="button"
              aria-pressed={range === r.id}
              onClick={() => {
                setRange(r.id);
                setHover(null);
              }}
              className={cx(
                'rounded px-2 py-1 text-sm',
                range === r.id ? 'bg-accent text-accent-ink' : 'text-ink-muted hover:text-ink',
              )}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {freshness === 'behind' && lastFng && (
        <p className="mt-2 text-sm text-warn" data-testid="fng-freshness" data-state="behind">
          F&amp;G behind — last reading {day(lastFng, prefs)}.
        </p>
      )}
      {greyed && lastFng && (
        <p className="mt-2 text-sm text-ink-muted" data-testid="fng-freshness" data-state="too_old">
          F&amp;G too old to use — last reading {day(lastFng, prefs)}, more than 3 trading days ago.
          Strategies read it as unknown.
        </p>
      )}

      <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Show on chart">
        {LEGEND.map((l) => (
          <button
            key={l.key}
            type="button"
            aria-pressed={!hidden.has(l.key)}
            onClick={() => toggle(l.key)}
            className={cx(
              'flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs',
              hidden.has(l.key)
                ? 'border-line text-ink-muted line-through'
                : 'border-line text-ink',
            )}
          >
            <span className="inline-block h-2 w-3 rounded-sm" style={{ background: l.color }} />
            {l.label}
          </button>
        ))}
      </div>

      {days.length > 1 ? (
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="mt-3 w-full select-none"
          style={{ touchAction: 'pan-y' }}
          role="img"
          aria-label="SPY and QQQ as percent change, Fear and Greed, and the VIX"
          data-testid="mood-chart"
          data-days={days.length}
          data-range={range}
          onPointerMove={onPointer}
          onPointerDown={onPointer}
          onPointerLeave={(e) => {
            if (e.pointerType === 'mouse') setHover(null);
          }}
        >
          {/* F&G zones behind everything. */}
          {!hidden.has('fngShade') &&
            zoneRuns(days).map((r) => {
              const z = FNG_ZONES.find((f) => f.rating === r.rating);
              if (!z?.color) return null;
              return (
                <rect
                  key={r.from}
                  x={x(r.from) - slot / 2}
                  width={(r.to - r.from + 1) * slot}
                  y={pad.t}
                  height={upperBottom - pad.t}
                  fill={greyed ? COLOR.grey : z.color}
                  fillOpacity={greyed ? z.opacity * 0.5 : z.opacity}
                  data-zone={r.rating}
                />
              );
            })}

          {/* Fixed 0–100 F&G axis on the right, gridlines at 25 / 50 / 75. */}
          {[25, 50, 75].map((v) => (
            <line
              key={v}
              x1={pad.l}
              x2={W - pad.r}
              y1={yFng(v)}
              y2={yFng(v)}
              stroke="var(--tm-line)"
              strokeDasharray="2 4"
              data-fng-grid={v}
            />
          ))}
          {[0, 25, 50, 75, 100].map((v) => (
            <text key={v} x={W - pad.r + 6} y={yFng(v) + 3} fontSize={10} fill={COLOR.fng}>
              {v}
            </text>
          ))}

          {/* % axis on the left, zero emphasised. */}
          {ticks.map((v) => (
            <g key={v}>
              <line
                x1={pad.l}
                x2={W - pad.r}
                y1={yPct(v)}
                y2={yPct(v)}
                stroke={v === 0 ? 'var(--tm-ink-muted)' : 'transparent'}
                strokeWidth={v === 0 ? 1.2 : 0}
              />
              <text
                x={pad.l - 6}
                y={yPct(v) + 3}
                fontSize={10}
                textAnchor="end"
                fill="var(--tm-ink-muted)"
              >
                {formatPercent(v, 1)}
              </text>
            </g>
          ))}

          {!hidden.has('fngLine') && (
            <path
              d={steppedPath(
                days.map((k) => k.fng),
                x,
                slot,
                yFng,
              )}
              fill="none"
              stroke={greyed ? COLOR.grey : COLOR.fng}
              strokeWidth={1.6}
              strokeDasharray={greyed ? '4 3' : undefined}
              data-testid="fng-line"
            />
          )}
          {!hidden.has('spy') && (
            <path d={line(pct.spy)} fill="none" stroke={COLOR.spy} strokeWidth={1.6} />
          )}
          {!hidden.has('qqq') && (
            <path d={line(pct.qqq)} fill="none" stroke={COLOR.qqq} strokeWidth={1.6} />
          )}

          {/* The VIX band along the bottom, on its own scale. */}
          <line
            x1={pad.l}
            x2={W - pad.r}
            y1={bandTop - 4}
            y2={bandTop - 4}
            stroke="var(--tm-line)"
          />
          {!hidden.has('vix') && (
            <>
              {areaPaths(
                days.map((k) => k.vix),
                x,
                yVix,
                plotBottom,
              ).map((p, k) => (
                <path
                  key={k}
                  d={p}
                  fill={COLOR.vix}
                  fillOpacity={0.22}
                  stroke={COLOR.vix}
                  strokeWidth={1}
                />
              ))}
              {(
                [
                  [30, '30 — fear-buy zone'],
                  [20, '20 — exit line'],
                ] as const
              ).map(([v, label]) => (
                <g key={v} data-vix-line={v}>
                  <line
                    x1={pad.l}
                    x2={W - pad.r}
                    y1={yVix(v)}
                    y2={yVix(v)}
                    stroke={COLOR.vix}
                    strokeDasharray="5 4"
                    strokeOpacity={0.8}
                  />
                  <text x={pad.l + 4} y={yVix(v) - 3} fontSize={9} fill={COLOR.vix}>
                    {label}
                  </text>
                </g>
              ))}
            </>
          )}
          <text x={pad.l - 6} y={bandTop + 10} fontSize={10} textAnchor="end" fill={COLOR.vix}>
            VIX
          </text>

          {xTicks.map((i, k) => (
            <text
              key={`${i}-${k}`}
              x={x(i)}
              y={H - 8}
              fontSize={10}
              textAnchor={k === 0 ? 'start' : k === xTicks.length - 1 ? 'end' : 'middle'}
              fill="var(--tm-ink-muted)"
            >
              {day(
                (days[i] as MoodDay).date,
                prefs,
                range === '3m' || range === '6m' ? false : true,
              )}
            </text>
          ))}

          {hover !== null && d && (
            <g pointerEvents="none">
              <line
                x1={x(hover)}
                x2={x(hover)}
                y1={pad.t}
                y2={plotBottom}
                stroke="var(--tm-ink-muted)"
                strokeWidth={0.8}
              />
              {!hidden.has('spy') && pct.spy[hover] != null && (
                <circle cx={x(hover)} cy={yPct(pct.spy[hover] as number)} r={3} fill={COLOR.spy} />
              )}
              {!hidden.has('qqq') && pct.qqq[hover] != null && (
                <circle cx={x(hover)} cy={yPct(pct.qqq[hover] as number)} r={3} fill={COLOR.qqq} />
              )}
              {!hidden.has('fngLine') && d.fng !== null && (
                <circle cx={x(hover)} cy={yFng(d.fng)} r={3} fill={COLOR.fng} />
              )}
              {!hidden.has('vix') && d.vix !== null && (
                <circle cx={x(hover)} cy={yVix(d.vix)} r={3} fill={COLOR.vix} />
              )}
            </g>
          )}
        </svg>
      ) : (
        <p className="mt-4 text-sm text-ink-muted">
          {loading ? 'Loading five years of daily prices…' : 'Not enough days to draw yet.'}
        </p>
      )}

      {d && shown !== null && (
        <div
          className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums"
          aria-live="polite"
          data-testid="mood-readout"
          data-date={d.date}
        >
          <span className="font-medium">{day(d.date, prefs)}</span>
          <Chip
            label="SPY"
            color={COLOR.spy}
            value={d.spy?.level != null ? level(d.spy.level) : null}
            pct={pct.spy[shown] ?? null}
          />
          <Chip
            label="QQQ"
            color={COLOR.qqq}
            value={d.qqq?.level != null ? level(d.qqq.level) : null}
            pct={pct.qqq[shown] ?? null}
          />
          <Chip label="VIX" color={COLOR.vix} value={d.vix !== null ? d.vix.toFixed(2) : null} />
          <Chip
            label="F&G"
            color={greyed ? COLOR.grey : COLOR.fng}
            value={d.fng !== null ? `${Math.round(d.fng)} ${word(fngRatingOf(d.fng))}` : 'no value'}
          />
        </div>
      )}

      {errors.length > 0 && (
        <p className="mt-2 text-sm text-danger">Some series could not load. {errors.join('; ')}</p>
      )}
      <p className="mt-3 text-xs text-ink-muted">
        Daily closes for finished sessions only; today joins after the close, and F&amp;G after its{' '}
        {FNG_PUBLISH_AT} New York reading. SPY stands in for the S&amp;P 500. SPY and QQQ % moves
        use dividend-adjusted closes from {series.spyAdj?.source ?? 'your price feed'}; the readout
        shows each day&rsquo;s split-adjusted close. VIX from{' '}
        {series.vix?.source ?? 'your index feed'}. Source: CNN Fear &amp; Greed Index.
      </p>
    </Card>
  );
}

function Chip({
  label,
  color,
  value,
  pct,
}: {
  label: string;
  color: string;
  value: string | null;
  pct?: number | null;
}) {
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap">
      <span className="inline-block h-2 w-2 rounded-full" style={{ background: color }} />
      <span className="text-ink-muted">{label}</span>
      <span>{value ?? '—'}</span>
      {pct != null && <span className="text-ink-muted">({formatPercent(pct, 2)})</span>}
    </span>
  );
}
