import { tradingDays } from '@tm/domain';
import type { Bar } from '@tm/domain';
import { backtestDataEra } from './data-era';
import { seriesKey, type LoadedData, type SeriesPlan } from './data';
import type { BacktestInputs } from './inputs';
import {
  INTRADAY_CHECKED,
  intradayQuality,
  type IntradayQuality,
  type IntradaySeries,
} from './intraday-quality';
import type { BacktestTrade } from './results';

/**
 * Data provenance (N788, spec Dec 18 P2-9). One label per run says where its
 * bars came from: the vendor and feed, how prices were adjusted and the dates.
 * It is read from the data versions the run stored (`alpaca-sip-…` since
 * N788; `alpaca-iex-…` before, a provider id that also named SIP-era runs, so
 * for those the run's date decides, see `data-era.ts`), so older runs get one
 * too. The run's `dataSource` column holds the same key from N788 on.
 */
export type ProvenanceKey = 'alpaca-sip' | 'alpaca-iex' | 'custom' | 'cboe' | 'demo' | 'mixed';

export interface Provenance {
  key: ProvenanceKey;
  vendor: string;
  feed: string;
  adjustment: string;
  from: string;
  to: string;
  /** "Alpaca · SIP (all US exchanges) · split and dividend adjusted · 2023-01-03 to 2023-12-29". */
  label: string;
}

const KEY_WORDS: Record<ProvenanceKey, { vendor: string; feed: string }> = {
  'alpaca-sip': { vendor: 'Alpaca', feed: 'SIP (all US exchanges)' },
  'alpaca-iex': { vendor: 'Alpaca', feed: 'IEX (one exchange)' },
  custom: { vendor: 'Custom feed', feed: 'its own' },
  cboe: { vendor: 'Cboe', feed: 'delayed' },
  demo: { vendor: 'Demo data', feed: 'made-up bars' },
  mixed: { vendor: 'Several sources', feed: 'mixed' },
};

const ADJUSTMENT_WORDS: Record<string, string> = {
  split_and_dividend: 'split and dividend adjusted',
  split_only: 'split adjusted',
  none: 'not adjusted',
};

/** The key of a data version, by its prefix; the run's date splits Alpaca's two eras. */
function versionKey(version: string, createdAt: Date | string): ProvenanceKey | undefined {
  if (version.startsWith('alpaca-sip-')) return 'alpaca-sip';
  if (version.startsWith('alpaca-iex-'))
    return backtestDataEra(createdAt) === 'iex' ? 'alpaca-iex' : 'alpaca-sip';
  if (version.startsWith('alpaca-')) return 'alpaca-sip';
  if (version.startsWith('custom-')) return 'custom';
  if (version.startsWith('cboe')) return 'cboe';
  if (version.startsWith('demo') || version.startsWith('test')) return 'demo';
  return undefined;
}

export function provenanceKey(
  dataVersions: readonly string[],
  createdAt: Date | string,
): ProvenanceKey {
  const keys = new Set<ProvenanceKey>();
  for (const v of dataVersions) {
    const k = versionKey(v, createdAt);
    if (k) keys.add(k);
  }
  if (keys.size === 1) return [...keys][0] as ProvenanceKey;
  if (keys.size === 0) return backtestDataEra(createdAt) === 'iex' ? 'alpaca-iex' : 'alpaca-sip';
  return 'mixed';
}

/** The keys `dataSource` held before N788 (one constant for every run). */
const LEGACY_SOURCES = new Set(['demo-history']);

export function runProvenance(run: {
  dataSource?: string | undefined;
  dataVersions?: readonly string[] | undefined;
  createdAt: Date | string;
  inputs: Pick<BacktestInputs, 'from' | 'to'> & { adjustment?: string | undefined };
}): Provenance {
  const stored =
    run.dataSource && !LEGACY_SOURCES.has(run.dataSource) && run.dataSource in KEY_WORDS
      ? (run.dataSource as ProvenanceKey)
      : undefined;
  const key = stored ?? provenanceKey(run.dataVersions ?? [], run.createdAt);
  const words = KEY_WORDS[key];
  const adjustment =
    ADJUSTMENT_WORDS[run.inputs.adjustment ?? 'split_and_dividend'] ??
    'split and dividend adjusted';
  return {
    key,
    ...words,
    adjustment,
    from: run.inputs.from,
    to: run.inputs.to,
    label: `${words.vendor} · ${words.feed} · ${adjustment} · ${run.inputs.from} to ${run.inputs.to}`,
  };
}

/** What a run's data was missing, for the Data quality section (N788). */
export interface DataQuality {
  /** Series left out of the run, with why. */
  dropped: { symbol: string; reason: string }[];
  /** Daily series with sessions missing between their first bar and the run's end. */
  gaps: { symbol: string; missingSessions: number; first: string }[];
  /** Daily bars with no volume (a price carried, not traded). */
  staleDays: { symbol: string; days: number }[];
  /** Series checked for gaps and stale days (daily ones). */
  seriesChecked: number;
  /**
   * N998 (ADR 0259): intraday series checked against the calendar's bars, one entry per bar
   * size the run read. Absent on runs from before N998 and on runs that read no intraday bars.
   */
  intraday?: IntradayQuality[];
}

export function dataQuality(
  data: Pick<LoadedData, 'series' | 'leftOut'>,
  plans: readonly SeriesPlan[],
  symbolOf: (instrumentId: string) => string | undefined,
  to: string,
  trades?: readonly BacktestTrade[],
): DataQuality {
  const out: DataQuality = {
    dropped: [...(data.leftOut ?? [])],
    gaps: [],
    staleDays: [],
    seriesChecked: 0,
  };
  const seen = new Set<string>();
  for (const plan of plans) {
    if (plan.spec.interval !== '1d') continue;
    const symbol = symbolOf(plan.spec.instrumentId) ?? plan.spec.instrumentId;
    const bars = [...data.series.entries()].find(([k]) =>
      k.startsWith(`${plan.spec.instrumentId}|1d|`),
    )?.[1];
    if (!bars || bars.length === 0 || seen.has(symbol)) continue;
    seen.add(symbol);
    out.seriesChecked++;
    const dayOf = (b: Bar) => b.start.slice(0, 10);
    const have = new Set(bars.map(dayOf));
    const firstDay = dayOf(bars[0] as Bar);
    const lastDay = dayOf(bars[bars.length - 1] as Bar);
    const end = lastDay < to ? lastDay : to;
    const missing = tradingDays(firstDay, end).filter((d) => !have.has(d));
    if (missing.length > 0)
      out.gaps.push({ symbol, missingSessions: missing.length, first: missing[0] as string });
    const stale = bars.filter((b) => b.volume.isZero()).length;
    if (stale > 0) out.staleDays.push({ symbol, days: stale });
  }
  // N998: intraday bars against the exchange calendar, regular session only.
  const intraday = new Map<string, Map<string, IntradaySeries>>();
  for (const plan of plans) {
    const { interval, instrumentId, session } = plan.spec;
    if (!INTRADAY_CHECKED.includes(interval) || session !== 'regular') continue;
    const bySeries = intraday.get(interval) ?? new Map<string, IntradaySeries>();
    intraday.set(interval, bySeries);
    // The plan's own series, by its exact key: another session or adjustment of
    // the same stock and bar size is a different series and is never inspected
    // in its place.
    const key = seriesKey(plan.spec);
    if (bySeries.has(key)) continue;
    const bars = data.series.get(key);
    if (!bars || bars.length === 0) continue;
    bySeries.set(key, {
      symbol: symbolOf(instrumentId) ?? instrumentId,
      instrumentId,
      bars,
    });
  }
  const checked = INTRADAY_CHECKED.filter((i) => (intraday.get(i)?.size ?? 0) > 0).map((i) =>
    intradayQuality(i, [...(intraday.get(i) as Map<string, IntradaySeries>).values()], to, trades),
  );
  if (checked.length > 0) out.intraday = checked;
  return out;
}
