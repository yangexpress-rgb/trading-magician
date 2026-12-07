import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import type { Bar } from '../market/bars';
import { atr, indicatorSeries } from '../market/indicators';
import { computeMetric, getMetric, metricsFor, type MetricReader } from './metrics';
import type { IndicatorExpr, MarketExpr } from './schema';

/**
 * ATR as a readable measure (brief v0.1, N645, ADR 0173): the hand fixture.
 *
 * Period 3. True range = max(H − L, |H − previous close|, |L − previous close|);
 * bar 1 has no previous close, so its TR is H − L, worked out but never used:
 * the first ATR is the simple average of the TRs of bars 2 to 4 (period + 1),
 * at bar 4; then ATR = (previous ATR × 2 + TR) / 3. Bar 5 gaps up and bar 9
 * gaps down, so their TR comes from the previous close, not from H − L.
 * The same table is published in docs/adr/0173-atr-readable-measure.md.
 */
const FIXTURE = [
  // bar, open, high, low, close, TR, how TR arises, ATR(3), ATR % of price (ATR ÷ close)
  { bar: 1, o: 10.0, h: 11.0, l: 9.0, c: 10.0, tr: '2', atr: undefined },
  { bar: 2, o: 10.0, h: 10.6, l: 9.4, c: 10.2, tr: '1.2', atr: undefined },
  { bar: 3, o: 10.2, h: 10.6, l: 9.7, c: 10.4, tr: '0.9', atr: undefined },
  { bar: 4, o: 10.4, h: 10.8, l: 9.9, c: 10.5, tr: '0.9', atr: '1' },
  { bar: 5, o: 11.8, h: 12.1, l: 11.6, c: 12.0, tr: '1.6', atr: '1.2' },
  { bar: 6, o: 12.0, h: 12.3, l: 11.7, c: 12.1, tr: '0.6', atr: '1' },
  { bar: 7, o: 12.1, h: 12.9, l: 11.6, c: 12.6, tr: '1.3', atr: '1.1' },
  { bar: 8, o: 12.6, h: 12.8, l: 12.3, c: 12.5, tr: '0.5', atr: '0.9' },
  { bar: 9, o: 10.9, h: 11.0, l: 10.7, c: 10.8, tr: '1.8', atr: '1.2' },
  { bar: 10, o: 10.8, h: 11.4, l: 10.5, c: 11.2, tr: '0.9', atr: '1.1' },
] as const;

const PERIOD = 3;

const BARS: Bar[] = FIXTURE.map((r, i) => ({
  start: new Date(Date.UTC(2026, 0, 5) + i * 86_400_000).toISOString(),
  end: new Date(Date.UTC(2026, 0, 5) + i * 86_400_000 + 23_400_000).toISOString(),
  open: new Decimal(r.o),
  high: new Decimal(r.h),
  low: new Decimal(r.l),
  close: new Decimal(r.c),
  volume: new Decimal(1_000_000),
}));

/** Reads the fixture as the engines do: `offset + barsBack` bars before bar `last` (0-based). */
function reader(last: number): MetricReader {
  const cache = new Map<string, (Decimal | undefined)[]>();
  return {
    value(expr: MarketExpr | IndicatorExpr, barsBack: number) {
      const at = last - expr.offset - barsBack;
      if (at < 0) return undefined;
      if (expr.kind === 'market')
        return (BARS[at] as unknown as Record<string, Decimal>)[expr.field];
      const key = `${expr.name}|${JSON.stringify(expr.params)}|${expr.field}`;
      if (!cache.has(key))
        cache.set(key, indicatorSeries(expr.name, expr.params, BARS, expr.field));
      return cache.get(key)?.[at];
    },
  };
}

const measure = (
  id: 'atr' | 'atr_pct',
  last: number,
  params: Record<string, number | string> = {},
) => computeMetric({ metric: id, params: { period: PERIOD, ...params } }, 'X', reader(last));

/** The fixture's TR column, from the stated formula. */
function trueRange(i: number): Decimal {
  const b = BARS[i]!;
  const prev = BARS[i - 1];
  if (!prev) return b.high.minus(b.low);
  return Decimal.max(
    b.high.minus(b.low),
    b.high.minus(prev.close).abs(),
    b.low.minus(prev.close).abs(),
  );
}

describe('ATR measures: hand fixture (N645)', () => {
  it('the TR column follows the formula, gap days from the previous close', () => {
    FIXTURE.forEach((r, i) => expect(trueRange(i).toString()).toBe(r.tr));
    // Bar 5 gapped up: H − L is 0.5, the TR 1.6 is |high − previous close|.
    expect(BARS[4]!.high.minus(BARS[4]!.low).toString()).toBe('0.5');
    // Bar 9 gapped down: H − L is 0.3, the TR 1.8 is |low − previous close|.
    expect(BARS[8]!.high.minus(BARS[8]!.low).toString()).toBe('0.3');
  });

  it('bar 1 TR is worked out but unused: the seed averages bars 2 to period + 1', () => {
    const seed = FIXTURE.slice(1, PERIOD + 1)
      .reduce((a, r) => a.plus(r.tr), new Decimal(0))
      .div(PERIOD);
    expect(seed.toString()).toBe('1');
    // Had bar 1's H − L been used, the seed would be (2 + 1.2 + 0.9) / 3 at bar 3.
    expect(measure('atr', 2)).toBeUndefined();
    expect(measure('atr', 3)?.toString()).toBe('1');
  });

  it('atr equals the ATR column at every bar, undefined before bar period + 1', () => {
    FIXTURE.forEach((r, i) => {
      const v = measure('atr', i);
      if (r.atr === undefined) expect(v).toBeUndefined();
      else expect(v?.toDecimalPlaces(12).toString()).toBe(r.atr);
    });
    // And it is the one ATR: the indicator's own values, unchanged.
    const direct = atr(BARS, PERIOD);
    FIXTURE.forEach((_, i) => expect(measure('atr', i)?.toString()).toBe(direct[i]?.toString()));
  });

  it('atr_pct = atr ÷ close at every defined bar (a fraction: 0.1 is 10%)', () => {
    FIXTURE.forEach((r, i) => {
      const pct = measure('atr_pct', i);
      if (r.atr === undefined) return expect(pct).toBeUndefined();
      expect(pct?.toString()).toBe(new Decimal(measure('atr', i)!).div(r.c).toString());
    });
    expect(measure('atr_pct', 4)?.toString()).toBe('0.1'); // 1.2 ÷ 12.0
    expect(measure('atr_pct', 7)?.toString()).toBe('0.072'); // 0.9 ÷ 12.5
  });

  it('non-daily intervals read the same ATR on those bars', () => {
    const r = reader(9);
    const seen: IndicatorExpr[] = [];
    const spy: MetricReader = {
      value: (expr, barsBack) => {
        if (expr.kind === 'indicator') seen.push(expr);
        return r.value(expr, barsBack);
      },
    };
    const v = computeMetric(
      { metric: 'atr', params: { period: PERIOD, interval: '5m' } },
      'X',
      spy,
    );
    expect(v?.toString()).toBe(measure('atr', 9)?.toString());
    expect(seen[0]?.interval).toBe('5m');
    expect(seen[0]?.name).toBe('ATR');
  });
});

describe('ATR measures: catalog entries (N645)', () => {
  it('are price measures for stocks and ETFs, not indices (no highs or lows)', () => {
    for (const id of ['atr', 'atr_pct']) {
      const spec = getMetric(id)!;
      expect(spec.category).toBe('price');
      expect(spec.assetClasses).toEqual(['stock', 'etf']);
      expect(spec.params.map((p) => [p.name, p.default])).toEqual([
        ['period', 14],
        ['interval', '1d'],
      ]);
      expect(metricsFor('stock').some((m) => m.id === id)).toBe(true);
      expect(metricsFor('index').some((m) => m.id === id)).toBe(false);
    }
    expect(getMetric('atr')!.unit).toBe('usd');
    expect(getMetric('atr_pct')!.unit).toBe('fraction');
    expect(getMetric('atr_pct')!.help).toContain('0.025 is 2.5%.');
    expect(getMetric('atr')!.help).toContain('the same ATR the ATR stop and ATR sizing use');
    expect(getMetric('atr')!.help).toContain('Price adjustment');
  });
});
