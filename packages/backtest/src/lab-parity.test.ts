import {
  computeMetric,
  computeOwnColumn,
  labColumns,
  nyDate,
  sameValue,
  type LabBarSeries,
} from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { SPY, spyBars } from './fixtures/spy-strategies';
import { MarketView } from './market';
import { loaded } from './test-utils';

/**
 * Pattern Lab requirements v0.1 §4 F4 (N739, ADR 0205): every Lab feature
 * that names an app measure equals that measure, as the app's own Decimal code
 * computes it through the back test's market view, at every bar. The companion
 * runs the same comparison on a sample of real bars each pass (the parity check).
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

describe('Pattern Lab features equal the app measures they name (F4)', () => {
  const bars = spyBars(700);
  const series = labSeries(bars);
  const columns = labColumns().filter((c) => c.kind === 'own' && c.app);
  const lab = new Map(columns.map((c) => [c.key, computeOwnColumn(series, c.family, c.params)]));

  it('covers the app-backed families', () => {
    expect(new Set(columns.map((c) => c.family))).toEqual(
      new Set([
        'ret',
        'ma_dist',
        'ma_slope',
        'vol',
        'atr_pct',
        'rel_vol',
        'rsi',
        'close_loc',
        'drawdown',
      ]),
    );
  });

  it('agrees at every bar, unknown where the app has no value', () => {
    const view = new MarketView(loaded({ [SPY]: bars }).series);
    let compared = 0;
    const mismatches: string[] = [];
    bars.forEach((b, i) => {
      view.advance(Date.parse(b.end));
      for (const c of columns) {
        const app = computeMetric(c.app!, SPY, view);
        const want = app ? app.toNumber() : NaN;
        const got = lab.get(c.key)![i]!;
        if (!sameValue(want, got, 1e-9))
          mismatches.push(`${c.key} bar ${i}: app ${want} lab ${got}`);
        if (!Number.isNaN(want)) compared++;
      }
    });
    expect(mismatches.slice(0, 10)).toEqual([]);
    expect(compared).toBeGreaterThan(columns.length * 400);
  });

  it('never reads a later bar: a value is the same on a series cut at its bar', () => {
    const cutAt = [30, 199, 251, 400, 699];
    for (const c of labColumns().filter((x) => x.kind === 'own')) {
      const full = computeOwnColumn(series, c.family, c.params);
      for (const at of cutAt) {
        const cut: LabBarSeries = {
          days: series.days.slice(0, at + 1),
          open: series.open.slice(0, at + 1),
          high: series.high.slice(0, at + 1),
          low: series.low.slice(0, at + 1),
          close: series.close.slice(0, at + 1),
          volume: series.volume.slice(0, at + 1),
          closeRaw: series.closeRaw.slice(0, at + 1),
          volumeRaw: series.volumeRaw.slice(0, at + 1),
        };
        const prefix = computeOwnColumn(cut, c.family, c.params);
        expect(sameValue(full[at]!, prefix[at]!, 1e-12), `${c.key} at ${at}`).toBe(true);
      }
    }
  });
});
