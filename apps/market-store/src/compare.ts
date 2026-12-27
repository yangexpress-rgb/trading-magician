import { createAlpacaHistory, type AlpacaClient } from '@tm/alpaca';
import {
  oneSideWithin,
  samePrice,
  sameVolume,
  type BarRequest,
  type BarSeries,
  type PriceAdjustment,
} from '@tm/domain';
import Decimal from 'decimal.js';
import {
  adjustBars,
  type Adjustment,
  type Rounding,
  type StoredBar,
  type VendorBar,
} from './adjust';
import type { Sql } from './db';
import type { EventFactors } from './factors';
import { createStoreHistory } from './read';
import type { MarketDataVendor } from './vendor';
import { must } from './util';

/**
 * `compare` (run once the key is in and the backfill is done): Alpaca's own
 * adjusted bars for a sample against the store's computed ones.
 *
 * 1. Rounding: for adjustment=split and =all, which rounding of raw × factors
 *    reproduces Alpaca's numbers exactly (full precision, 2 to 6 decimals,
 *    half-up or half-even; volume whole or not), with the largest difference
 *    and the first differing days for the best one.
 * 2. End to end: the app's own Alpaca history code (opening auctions on, as
 *    back tests run it) over Alpaca and over the store, per symbol and
 *    adjustment: data version, every bar and the warnings.
 *
 * It reads; it writes nothing to the store. Requests go through the same cap
 * and window guard as the updater.
 */

export const COMPARE_SAMPLE = [
  'NVDA', // 10:1 split 2024-06-10
  'AVGO', // 10:1 split 2024-07-15
  'CMG', // 50:1 split 2024-06-26
  'WMT', // 3:1 split 2024-02-26
  'KO', // quarterly dividends
  'AAPL', // 4:1 split 2020-08-31, dividends
  'TSLA', // 5:1 2020-08-31, 3:1 2022-08-25, no dividends
  'GE', // spin-offs GEHC 2023-01-04, GEV 2024-04-02; 1:8 reverse split 2021-08-02
  'MMM', // spin-off SOLV 2024-04-01
  'SPY', // ETF dividends
];

const PRICE_KEYS = ['o', 'h', 'l', 'c', 'vw'] as const;

export interface RoundingCandidate {
  label: string;
  rounding: Rounding;
}

export const ROUNDING_CANDIDATES: RoundingCandidate[] = [
  { label: 'full precision', rounding: { priceDecimals: null, roundVolume: false } },
  ...[2, 3, 4, 5, 6].flatMap((d) => [
    {
      label: `${d} decimals half-up, whole volume`,
      rounding: { priceDecimals: d, roundVolume: true, mode: Decimal.ROUND_HALF_UP },
    },
    {
      label: `${d} decimals half-even, whole volume`,
      rounding: { priceDecimals: d, roundVolume: true, mode: Decimal.ROUND_HALF_EVEN },
    },
  ]),
];

export interface FieldStudy {
  symbol: string;
  adjustment: Adjustment;
  compared: number;
  onlyVendor: number;
  onlyStore: number;
  /** Bars equal in every field, per candidate label. */
  exact: Record<string, number>;
  /** Largest |vendor − full-precision store| over prices, and its relative size. */
  maxAbsDiff: number;
  maxRelDiff: number;
  /** First differing days under the best candidate. */
  samples: { t: string; field: string; vendor: number; store: number }[];
  /** The rule 5-minute bars are served with (`alpacaPrice`, N843): bars equal, first differences. */
  asAlpaca: { exact: number; samples: FieldStudy['samples'] };
}

/** One symbol and adjustment: vendor bars against the store's under every candidate (pure). */
export function studyRounding(
  symbol: string,
  adjustment: Adjustment,
  vendorBars: readonly VendorBar[],
  stored: readonly StoredBar[],
  events: readonly EventFactors[],
  asOf: string,
  candidates: readonly RoundingCandidate[] = ROUNDING_CANDIDATES,
): FieldStudy & { best: string | null } {
  const byT = new Map(vendorBars.map((b) => [b.t, b]));
  const storeTs = new Set(stored.map((b) => b.t));
  const exact: Record<string, number> = {};
  const computed = new Map<string, Map<string, VendorBar>>();
  for (const c of candidates) {
    const bars = adjustBars(stored, events, adjustment, asOf, c.rounding);
    computed.set(c.label, new Map(bars.map((b) => [b.t, b])));
    let n = 0;
    for (const b of bars) {
      const v = byT.get(b.t);
      if (!v) continue;
      if (PRICE_KEYS.every((k) => v[k] === b[k]) && v.v === b.v && v.n === b.n) n += 1;
    }
    exact[c.label] = n;
  }
  const full = must(computed.get(must(candidates[0]).label));
  let maxAbs = 0;
  let maxRel = 0;
  let compared = 0;
  for (const [t, v] of byT) {
    const s = full.get(t);
    if (!s) continue;
    compared += 1;
    for (const k of PRICE_KEYS) {
      const a = v[k];
      const b = s[k];
      if (a === undefined || b === undefined) continue;
      const d = Math.abs(a - b);
      maxAbs = Math.max(maxAbs, d);
      if (a !== 0) maxRel = Math.max(maxRel, d / Math.abs(a));
    }
  }
  const ranked = Object.entries(exact).sort((a, b) => b[1] - a[1]);
  const best = ranked[0] && ranked[0][1] > 0 ? ranked[0][0] : null;
  const differences = (mine: ReadonlyMap<string, VendorBar> | undefined, max: number) => {
    const found: FieldStudy['samples'] = [];
    for (const [t, v] of byT) {
      const s = mine?.get(t);
      if (!s) continue;
      for (const k of [...PRICE_KEYS, 'v' as const])
        if (v[k] !== s[k] && found.length < max)
          found.push({ t, field: k, vendor: v[k] ?? NaN, store: s[k] ?? NaN });
    }
    return found;
  };
  const samples = best ? differences(computed.get(best), 5) : [];
  const served = new Map(
    adjustBars(stored, events, adjustment, asOf, {
      priceDecimals: null,
      roundVolume: true,
      asAlpaca: true,
    }).map((b) => [b.t, b]),
  );
  let servedExact = 0;
  for (const [t, v] of byT) {
    const s = served.get(t);
    if (s && PRICE_KEYS.every((k) => v[k] === s[k]) && v.v === s.v && v.n === s.n) servedExact += 1;
  }
  return {
    symbol,
    adjustment,
    compared,
    onlyVendor: [...byT.keys()].filter((t) => !storeTs.has(t)).length,
    onlyStore: [...storeTs].filter((t) => !byT.has(t)).length,
    exact,
    maxAbsDiff: maxAbs,
    maxRelDiff: maxRel,
    samples,
    asAlpaca: { exact: servedExact, samples: differences(served, 20) },
    best,
  };
}

export interface SeriesCheck {
  symbol: string;
  adjustment: PriceAdjustment;
  sameVersion: boolean;
  bars: { vendor: number; store: number };
  differing: number;
  /** N884: bars not the same within T1's tolerance (of `differing`), and whether all were equal. */
  beyond: number;
  exact: boolean;
  firstDiffering: string | null;
  /** The first bars that differ, field by field (N897). */
  samples: { start: string; field: string; vendor: string; store: string }[];
  sameWarnings: boolean;
  error?: string;
}

const SERIES_FIELDS = ['open', 'high', 'low', 'close', 'volume'] as const;
const SAMPLES = 60;

const sameBar = (a: BarSeries['bars'][number], b: BarSeries['bars'][number]) =>
  a.start === b.start &&
  a.end === b.end &&
  a.open.eq(b.open) &&
  a.high.eq(b.high) &&
  a.low.eq(b.low) &&
  a.close.eq(b.close) &&
  a.volume.eq(b.volume);

const near = (a: BarSeries['bars'][number], b: BarSeries['bars'][number]) =>
  a.start === b.start &&
  a.end === b.end &&
  samePrice(a.open.toNumber(), b.open.toNumber()) &&
  samePrice(a.high.toNumber(), b.high.toNumber()) &&
  samePrice(a.low.toNumber(), b.low.toNumber()) &&
  samePrice(a.close.toNumber(), b.close.toNumber()) &&
  sameVolume(a.volume.toNumber(), b.volume.toNumber());

/** Two series as the back tester would see them (pure). */
export function compareSeries(
  symbol: string,
  adjustment: PriceAdjustment,
  vendor: BarSeries,
  store: BarSeries,
): SeriesCheck {
  const byStart = new Map(store.bars.map((b) => [b.start, b]));
  let differing = 0;
  let beyond = 0;
  const oneSide: string[] = [];
  let first: string | null = null;
  const samples: SeriesCheck['samples'] = [];
  for (const b of vendor.bars) {
    const s = byStart.get(b.start);
    if (!s || !sameBar(b, s)) {
      differing += 1;
      first ??= b.start;
      if (!s) oneSide.push(b.start);
      else {
        if (!near(b, s)) beyond += 1;
        for (const field of SERIES_FIELDS)
          if (!b[field].eq(s[field]) && samples.length < SAMPLES)
            samples.push({
              start: b.start,
              field,
              vendor: b[field].toString(),
              store: s[field].toString(),
            });
      }
    }
  }
  const vendorStarts = new Set(vendor.bars.map((b) => b.start));
  for (const s of store.bars) {
    if (!vendorStarts.has(s.start)) {
      differing += 1;
      oneSide.push(s.start);
      if (!first || s.start < first) first = s.start;
    }
  }
  // Days held by one side only are the same within T1 while at most two a year are (N884).
  if (!oneSideWithin(oneSide)) beyond += oneSide.length;
  return {
    symbol,
    adjustment,
    sameVersion: vendor.dataVersion === store.dataVersion,
    bars: { vendor: vendor.bars.length, store: store.bars.length },
    differing,
    beyond,
    exact: differing === 0 && vendor.dataVersion === store.dataVersion,
    firstDiffering: first,
    samples,
    sameWarnings: JSON.stringify(vendor.warnings) === JSON.stringify(store.warnings),
  };
}

export interface CompareReport {
  from: string;
  to: string;
  asOf: string;
  studies: (FieldStudy & { best: string | null })[];
  recommended: string | null;
  series: SeriesCheck[];
}

async function loadStored(sql: Sql, symbol: string, from: string, to: string) {
  const [inst] = await sql<{ id: string }[]>`
    SELECT instrument_id AS id FROM store.instrument WHERE symbol = ${symbol} AND ticker_of IS NULL
    ORDER BY app_instrument_id NULLS LAST LIMIT 1`;
  if (!inst) return null;
  const bars = await sql<StoredBar[]>`
    SELECT day::text AS day, t, o::text AS o, h::text AS h, l::text AS l, c::text AS c,
           v::text AS v, n::text AS n, vw::text AS vw
      FROM store.bar_1d_raw WHERE instrument_id = ${inst.id} AND day BETWEEN ${from} AND ${to}
     ORDER BY day`;
  const events = await sql<EventFactors[]>`
    SELECT f.ex_date::text AS "exDate", f.split_ratio::text AS "splitRatio",
           f.dividend_factor::text AS "dividendFactor", f.spinoff_factor::text AS "spinoffFactor",
           f.status
      FROM store.factor f JOIN store.factor_set s
        ON s.instrument_id = f.instrument_id AND s.set_no = f.set_no AND s.is_current
     WHERE f.instrument_id = ${inst.id}`;
  return { bars, events };
}

export async function runCompare(
  sql: Sql,
  vendor: MarketDataVendor,
  appClient: Pick<AlpacaClient, 'data'>,
  input: {
    symbols: readonly string[];
    from: string;
    to: string;
    asOf: string;
    rounding: Rounding;
    now: () => Date;
    /** N897: intraday bars as back tests read them; the rounding study is of daily bars only. */
    interval?: '1d' | '1h' | '5m';
    fiveMinute?: 'aggregate' | 'stored';
  },
  log: (line: string) => void = () => {},
): Promise<CompareReport> {
  const studies: CompareReport['studies'] = [];
  const totals = new Map<string, number>();
  const interval = input.interval ?? '1d';
  for (const adjustment of interval === '1d' ? (['split', 'all'] as const) : []) {
    const got = await vendor.dailyBars(input.symbols, input.from, input.to, adjustment);
    for (const symbol of input.symbols) {
      const stored = await loadStored(sql, symbol, input.from, input.to);
      if (!stored) {
        log(`${symbol}: not in the store, skipped.`);
        continue;
      }
      const s = studyRounding(
        symbol,
        adjustment,
        got.data.get(symbol) ?? [],
        stored.bars,
        stored.events,
        input.asOf,
      );
      studies.push(s);
      for (const [label, n] of Object.entries(s.exact))
        totals.set(label, (totals.get(label) ?? 0) + n);
      log(
        `${symbol} ${adjustment}: ${s.compared} bars, best "${s.best ?? 'none'}" ` +
          `${s.best ? s.exact[s.best] : 0}/${s.compared} exact, max diff ${s.maxAbsDiff.toPrecision(3)}; ` +
          `rounded as Alpaca does ${s.asAlpaca.exact}/${s.compared}`,
      );
    }
  }
  const recommended = [...totals.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  const series: SeriesCheck[] = [];
  const vendorHistory = createAlpacaHistory(appClient as unknown as AlpacaClient, {
    now: input.now,
    openingAuctions: true,
  });
  const storeHistory = createStoreHistory(sql, {
    rounding: input.rounding,
    now: input.now,
    openingAuctions: true,
    ...(input.fiveMinute ? { fiveMinute: input.fiveMinute } : {}),
  });
  for (const adjustment of ['none', 'split_only', 'split_and_dividend'] as const) {
    for (const symbol of input.symbols) {
      const req: BarRequest = {
        instrumentId: symbol,
        symbol,
        assetClass: 'stock',
        interval,
        from: input.from,
        to: input.to,
        adjustment,
        session: 'regular',
      };
      try {
        const [a, b] = [await vendorHistory.getBars(req), await storeHistory.getBars(req)];
        const check = compareSeries(symbol, adjustment, a, b);
        series.push(check);
        log(
          `${symbol} ${adjustment}: ${check.differing} differing of ${check.bars.vendor}, ` +
            `data version ${check.sameVersion ? 'same' : 'different'}`,
        );
        if (interval !== '1d')
          for (const x of check.samples)
            log(`  ${x.start} ${x.field}: Alpaca ${x.vendor}, store ${x.store}`);
      } catch (e) {
        series.push({
          symbol,
          adjustment,
          sameVersion: false,
          bars: { vendor: 0, store: 0 },
          differing: -1,
          beyond: -1,
          exact: false,
          firstDiffering: null,
          samples: [],
          sameWarnings: false,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }
  return { from: input.from, to: input.to, asOf: input.asOf, studies, recommended, series };
}
