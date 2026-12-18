import {
  barsSinceExtreme,
  computeMetric,
  computeMlV1,
  ML_V1_COLUMNS,
  nyDate,
  sameValue,
  type LabBarSeries,
} from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { SPY, spyBars } from './fixtures/spy-strategies';
import { MarketView } from './market';
import { loaded } from './test-utils';

/**
 * ML feature store spec §0.5 (ADR 0210): every ml_v1 feature marked "= engine"
 * equals the app's own metric with those params, at every bar (1e-9), and no
 * feature reads a later bar (spec §12.1).
 */

function labSeries(bars: ReturnType<typeof spyBars>): LabBarSeries {
  const n = bars.length;
  const f = (pick: (i: number) => number) => Float64Array.from({ length: n }, (_, i) => pick(i));
  return {
    days: bars.map((b) => nyDate(new Date(Date.parse(b.end) - 1))),
    open: f((i) => bars[i]!.open.toNumber()),
    high: f((i) => bars[i]!.high.toNumber()),
    low: f((i) => bars[i]!.low.toNumber()),
    close: f((i) => bars[i]!.close.toNumber()),
    volume: f((i) => bars[i]!.volume.toNumber()),
    closeRaw: f((i) => bars[i]!.close.toNumber()),
    volumeRaw: f((i) => bars[i]!.volume.toNumber()),
  };
}

const cut = (s: LabBarSeries, at: number): LabBarSeries => ({
  days: s.days.slice(0, at + 1),
  open: s.open.slice(0, at + 1),
  high: s.high.slice(0, at + 1),
  low: s.low.slice(0, at + 1),
  close: s.close.slice(0, at + 1),
  volume: s.volume.slice(0, at + 1),
  closeRaw: s.closeRaw.slice(0, at + 1),
  volumeRaw: s.volumeRaw.slice(0, at + 1),
});

describe('ml_v1 features equal the engine metrics they name (spec §0.5)', () => {
  const bars = spyBars(700);
  const series = labSeries(bars);
  const values = computeMlV1(series, { days: series.days, close: series.close });

  it('names the spec engine metrics', () => {
    expect(new Set(ML_V1_COLUMNS.filter((c) => c.app).map((c) => c.app!.metric))).toEqual(
      new Set([
        'return_days',
        'ma_distance',
        'ma_slope',
        'days_since_high',
        'rsi',
        'volatility',
        'atr_pct',
        'relative_volume',
        'close_location',
      ]),
    );
  });

  it('agrees at every bar, unknown where the app has no value', () => {
    const view = new MarketView(loaded({ [SPY]: bars }).series);
    const mismatches: string[] = [];
    let compared = 0;
    bars.forEach((b, i) => {
      view.advance(Date.parse(b.end));
      ML_V1_COLUMNS.forEach((c, k) => {
        // days_since_high reads an indicator series the market view doesn't carry: below.
        if (!c.app || c.app.metric === 'days_since_high') return;
        const app = computeMetric(c.app, SPY, view);
        const want = app ? app.toNumber() : NaN;
        const got = values[k]![i]!;
        if (!sameValue(want, got, 1e-9))
          mismatches.push(`${c.key} bar ${i}: app ${want} ml ${got}`);
        if (!Number.isNaN(want)) compared++;
      });
    });
    expect(mismatches.slice(0, 10)).toEqual([]);
    expect(compared).toBeGreaterThan(14 * 400);
  });

  it('counts days since the high as the app’s indicator does (ties from the latest day)', () => {
    const k = ML_V1_COLUMNS.findIndex((c) => c.key === 'mom_days_since_high_252');
    const app = barsSinceExtreme(
      bars.map((b) => b.high),
      252,
      'max',
    );
    app.forEach((v, i) => expect(sameValue(v ? v.toNumber() : NaN, values[k]![i]!, 0)).toBe(true));
  });

  it('never reads a later bar (spec §12.1): a value is the same on a series cut at its bar', () => {
    for (const at of [30, 61, 199, 251, 400, 699]) {
      const part = cut(series, at);
      const prefix = computeMlV1(part, { days: part.days, close: part.close });
      ML_V1_COLUMNS.forEach((c, k) =>
        expect(sameValue(values[k]![at]!, prefix[k]![at]!, 0), `${c.key} at ${at}`).toBe(true),
      );
    }
  });

  it('spec §12.1: 50 random (stock, day) pairs read the same on bars cut at that day', () => {
    let seed = 20261217;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const spy = { days: series.days, close: series.close };
    for (let k = 0; k < 5; k++) {
      // A stock of its own: SPY's bars times a random walk, its own volume.
      let walk = 1;
      const scale = Float64Array.from(
        series.close,
        () => (walk *= Math.exp((rand() - 0.5) * 0.04)),
      );
      const vol = Float64Array.from(series.volume, (v) => v * (0.5 + rand()));
      const times = (a: Float64Array) => Float64Array.from(a, (v, i) => v * scale[i]!);
      const stock: LabBarSeries = {
        days: series.days,
        open: times(series.open),
        high: times(series.high),
        low: times(series.low),
        close: times(series.close),
        volume: vol,
        closeRaw: times(series.closeRaw),
        volumeRaw: vol,
      };
      const full = computeMlV1(stock, spy);
      for (let j = 0; j < 10; j++) {
        const at = Math.floor(rand() * stock.days.length);
        const part = computeMlV1(cut(stock, at), {
          days: spy.days.slice(0, at + 1),
          close: spy.close.slice(0, at + 1),
        });
        ML_V1_COLUMNS.forEach((c, i) =>
          expect(sameValue(full[i]![at]!, part[i]![at]!, 0), `stock ${k} ${c.key} at ${at}`).toBe(
            true,
          ),
        );
      }
    }
  });

  it('is unknown until its full look-back (spec §0.4)', () => {
    const at = (key: string) => values[ML_V1_COLUMNS.findIndex((c) => c.key === key)]!;
    expect(Number.isNaN(at('mom_ret_252_21')[251]!)).toBe(true);
    expect(Number.isNaN(at('mom_ret_252_21')[252]!)).toBe(false);
    expect(Number.isNaN(at('vol_beta_spy_120')[119]!)).toBe(true);
    expect(at('vol_beta_spy_120')[300]!).toBeCloseTo(1, 9); // SPY against itself
    expect(at('vol_idio_60')[300]!).toBeCloseTo(0, 9);
  });
});
