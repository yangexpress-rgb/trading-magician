import type { VendorBar } from './adjust';
import type { Sql } from './db';
import {
  aggregateBars,
  canonicalT,
  dayWindow,
  missingIntraday,
  readIntradayRows,
  type IntradayRow,
} from './intraday';
import type { ScopeInstrument } from './universe';
import type { IntradayVendor } from './vendor';

/**
 * `compare-5m` (N818): Alpaca's own raw 5Min bars for a sample against the
 * 5-minute bars the store builds from its 1-minute bars. Every field must be
 * equal (the app's data version is a digest of the whole JSON, VWAP and trade
 * count included) for `aggregate` to stand in for Alpaca's; otherwise back
 * tests read Alpaca's stored 5Min bars (`fiveMinuteSource: stored`, after
 * `backfill-minute --series 5m`). It reads; it writes nothing to the store.
 *
 * `compare-1h` (N844) does the same for the 30-minute bars hourly ones are joined from (N847). Those are always built, so it only
 * measures: a VWAP or volume that differs changes the data version, not a back test's prices.
 */

export const FIVE_MIN_SAMPLE = ['SPY', 'AAPL', 'NVDA', 'KO', 'GE', 'CMG', 'TSLA', 'MMM'];
const FIELDS = ['o', 'h', 'l', 'c', 'v', 'n', 'vw'] as const;

export interface FiveMinuteStudy {
  compared: number;
  identical: number;
  onlyAlpaca: number;
  onlyStore: number;
  /** Bars differing per field. */
  differing: Record<(typeof FIELDS)[number], number>;
  samples: {
    symbol: string;
    t: string;
    field: string;
    alpaca: number | null;
    store: number | null;
  }[];
}

const asNum = (s: string | null) => (s === null ? null : Number(s));

/** One symbol's comparison (pure), added into `study`. */
export function compareFiveMinute(
  symbol: string,
  alpaca: readonly VendorBar[],
  built: readonly IntradayRow[],
  study: FiveMinuteStudy,
): FiveMinuteStudy {
  const mine = new Map(built.map((b) => [canonicalT(b.ts), b]));
  const seen = new Set<string>();
  for (const a of alpaca) {
    const t = canonicalT(Date.parse(a.t));
    seen.add(t);
    const b = mine.get(t);
    if (!b) {
      study.onlyAlpaca += 1;
      continue;
    }
    study.compared += 1;
    let same = true;
    for (const f of FIELDS) {
      const x = a[f] ?? null;
      const y = asNum(b[f]);
      if (x !== y) {
        same = false;
        study.differing[f] += 1;
        if (study.samples.length < 20)
          study.samples.push({ symbol, t, field: f, alpaca: x, store: y });
      }
    }
    if (same) study.identical += 1;
  }
  for (const t of mine.keys()) if (!seen.has(t)) study.onlyStore += 1;
  return study;
}

export const emptyStudy = (): FiveMinuteStudy => ({
  compared: 0,
  identical: 0,
  onlyAlpaca: 0,
  onlyStore: 0,
  differing: { o: 0, h: 0, l: 0, c: 0, v: 0, n: 0, vw: 0 },
  samples: [],
});

/** The 5-minute source that matches Alpaca on the sample. */
export const recommendFive = (s: FiveMinuteStudy): 'aggregate' | 'stored' =>
  s.compared > 0 && s.identical === s.compared && s.onlyAlpaca === 0 && s.onlyStore === 0
    ? 'aggregate'
    : 'stored';

export async function runCompareFive(
  sql: Sql,
  vendor: IntradayVendor,
  instruments: readonly ScopeInstrument[],
  range: { from: string; to: string },
  timeframe: '5Min' | '30Min' = '5Min',
): Promise<FiveMinuteStudy & { recommended: 'aggregate' | 'stored'; requests: number }> {
  const study = emptyStudy();
  const { start, end } = dayWindow(range.from, range.to);
  const missing = await missingIntraday(
    sql,
    'bar_1m',
    instruments.map((i) => i.instrumentId),
    range.from,
    range.to,
  );
  if (missing.length) throw new Error('The store does not hold 1-minute bars for the whole sample');
  const alpaca = new Map<string, VendorBar[]>();
  const r = await vendor.intradayBars(
    instruments.map((i) => i.symbol),
    timeframe,
    start,
    end,
    async (page) => {
      for (const [s, list] of page) alpaca.set(s, [...(alpaca.get(s) ?? []), ...list]);
    },
  );
  for (const i of instruments) {
    const minutes = await readIntradayRows(
      sql,
      'bar_1m',
      i.instrumentId,
      Date.parse(start),
      Date.parse(end),
      10_000_000,
      true,
    );
    compareFiveMinute(
      i.symbol,
      alpaca.get(i.symbol) ?? [],
      aggregateBars(minutes, timeframe === '30Min' ? 30 : 5),
      study,
    );
  }
  return { ...study, recommended: recommendFive(study), requests: r.requests };
}
