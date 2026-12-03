import { describe, expect, it } from 'vitest';
import {
  abnormalVolume,
  closeLocation,
  computeDailyFactors,
  FACTOR_CATALOGUE_V1,
  factorSpec,
  flowConfirmed,
  priorVolumeMedian,
} from './factors';

/**
 * Flow signals Phase 1, P0 (brief v0.2 §3, §6, §8 checks 1–4; N556).
 * The fixtures' numbers are the brief's illustrative ones, not market data.
 */

const reader = { value: () => undefined };
const PRICE = new Set(['price'] as const);

/** 25 days at `lo` and 25 at `hi`, alternating so sorting matters, then day T. */
function series(
  lo: number,
  hi: number,
  day: { open: number; high: number; low: number; close: number; volume: number },
  prevClose = day.open,
) {
  const volume: number[] = [];
  const close: number[] = [];
  const high: number[] = [];
  const low: number[] = [];
  for (let i = 0; i < 50; i++) {
    volume.push(i % 2 === 0 ? hi : lo);
    close.push(prevClose);
    high.push(prevClose + 1);
    low.push(prevClose - 1);
  }
  volume.push(day.volume);
  close.push(day.close);
  high.push(day.high);
  low.push(day.low);
  return { close, volume, high, low, at: 50 };
}

const factors = (d: ReturnType<typeof series>) =>
  computeDailyFactors('X', reader, d, undefined, 0, new Set(PRICE));

describe('catalogue entries (brief v0.2 §3)', () => {
  it('both factors are price, scope all, cross and own, with plain labels', () => {
    for (const id of ['abnormal_volume', 'close_location']) {
      const f = factorSpec(id);
      expect(f?.category).toBe('price');
      expect(f?.scope).toBe('all');
      expect(f?.modes).toEqual(['cross', 'own']);
      expect(f?.label).not.toMatch(/order.flow|imbalance/i);
      expect(f?.definition).not.toMatch(/order.flow|imbalance/i);
    }
    expect(factorSpec('abnormal_volume')?.label).toBe('Abnormal volume (vs 50-day median)');
    expect(factorSpec('close_location')?.label).toBe("Close location in the day's range");
  });
  it('leaves volume_ratio_60 and session.close_position as they were (check 4)', () => {
    expect(factorSpec('volume_ratio_60')).toMatchObject({
      category: 'price',
      label: 'Volume vs 60-day average',
      definition: "Today's volume ÷ the average volume of the 60 trading days before",
      modes: ['cross', 'own'],
      scope: 'all',
    });
    expect(factorSpec('session.close_position')).toMatchObject({
      category: 'session',
      modes: ['own'],
      scope: 'options_universe',
    });
    expect(new Set(FACTOR_CATALOGUE_V1.map((f) => f.id)).size).toBe(FACTOR_CATALOGUE_V1.length);
  });
});

describe('fixtures (brief v0.2 §6, check 1)', () => {
  it('A: 1.80, 0.84, flow-confirmed; day-T return +2.38%', () => {
    const d = series(
      800_000,
      1_200_000,
      { open: 50, high: 52, low: 49.5, close: 51.6, volume: 1_800_000 },
      50.4,
    );
    expect(priorVolumeMedian(d.volume, d.at)).toBe(1_000_000);
    const v = factors(d);
    expect(v.abnormal_volume).toBeCloseTo(1.8, 12);
    expect(v.close_location).toBeCloseTo(0.84, 12);
    expect(flowConfirmed(v)).toBe(true);
    expect(51.6 / 50.4 - 1).toBeCloseTo(0.0238095238, 9);
  });
  it('B: 1.24, 0.875, not confirmed (ordinary volume)', () => {
    const d = series(400_000, 600_000, {
      open: 29,
      high: 30,
      low: 28.8,
      close: 29.85,
      volume: 620_000,
    });
    expect(priorVolumeMedian(d.volume, d.at)).toBe(500_000);
    const v = factors(d);
    expect(v.abnormal_volume).toBeCloseTo(1.24, 12);
    expect(v.close_location).toBeCloseTo(0.875, 12);
    expect(flowConfirmed(v)).toBe(false);
  });
  it('C: 1.50 exactly, close_location unknown on a zero-range day, not confirmed', () => {
    const d = series(500_000, 700_000, { open: 20, high: 20, low: 20, close: 20, volume: 900_000 });
    expect(priorVolumeMedian(d.volume, d.at)).toBe(600_000);
    const v = factors(d);
    expect(v.abnormal_volume).toBe(1.5);
    expect('close_location' in v).toBe(false);
    expect(flowConfirmed(v)).toBe(false);
  });
  it('both thresholds are inclusive, including a 0.75 that binary rounding puts just below', () => {
    // (8.44 − 5.44) ÷ (9.44 − 5.44) is 0.75 in decimal, 0.7499999999999999 in floating point.
    const c = closeLocation(8.44, 9.44, 5.44) as number;
    expect(c).toBeLessThan(0.75);
    expect(flowConfirmed({ abnormal_volume: 1.5, close_location: c })).toBe(true);
    expect(flowConfirmed({ abnormal_volume: 1.5, close_location: 0.75 })).toBe(true);
    expect(flowConfirmed({ abnormal_volume: 1.4999, close_location: 1 })).toBe(false);
    expect(flowConfirmed({ abnormal_volume: 3, close_location: 0.7499 })).toBe(false);
  });
});

describe('unknown handling (check 3)', () => {
  const flat = (n: number, v = 1000) => Array.from({ length: n }, () => v);
  it('(a) 49 prior known volumes: unknown; 50: known', () => {
    expect(abnormalVolume([...flat(49), 2000], 49)).toBeUndefined();
    expect(abnormalVolume([...flat(50), 2000], 50)).toBe(2);
  });
  it('(a) missing volumes are skipped: the window is the 50 most recent days with a volume', () => {
    const vol = [...flat(50), NaN, 2000];
    expect(abnormalVolume(vol, 51)).toBe(2);
    expect(abnormalVolume([...flat(49), NaN, 2000], 50)).toBeUndefined();
  });
  it('(b) high = low: unknown; a missing input: unknown', () => {
    expect(closeLocation(20, 20, 20)).toBeUndefined();
    expect(closeLocation(20, undefined, 19)).toBeUndefined();
    expect(closeLocation(20, 21, NaN)).toBeUndefined();
    expect(closeLocation(19, 21, 19)).toBe(0);
    expect(closeLocation(21, 21, 19)).toBe(1);
  });
  it('(c) a missing volume on day T is unknown, a stored 0 is 0', () => {
    expect(abnormalVolume([...flat(50), NaN], 50)).toBeUndefined();
    expect(abnormalVolume([...flat(50), 0], 50)).toBe(0);
    const v = computeDailyFactors(
      'X',
      reader,
      { close: flat(51, 10), volume: [...flat(50), 0], at: 50 },
      undefined,
      0,
      new Set(PRICE),
    );
    expect(v.abnormal_volume).toBe(0);
    // Without high/low the close leg is unknown, not 0.
    expect('close_location' in v).toBe(false);
  });
  it('a zero median has no ratio: unknown', () => {
    expect(abnormalVolume([...flat(50, 0), 5], 50)).toBeUndefined();
  });
  it('(d) an unknown leg never makes the condition true and is never read as 0', () => {
    expect(flowConfirmed({ close_location: 0.9 })).toBe(false);
    expect(flowConfirmed({ abnormal_volume: 2 })).toBe(false);
    expect(flowConfirmed({ abnormal_volume: null, close_location: 0.9 })).toBe(false);
    expect(flowConfirmed({ abnormal_volume: 2, close_location: NaN })).toBe(false);
  });
  it('the median resists one freak day, where the 60-day mean does not', () => {
    const vol = [...flat(59), 1_000_000, 1000];
    const v = computeDailyFactors(
      'X',
      reader,
      { close: flat(61, 10), volume: vol, at: 60 },
      undefined,
      0,
      new Set(PRICE),
    );
    expect(v.abnormal_volume).toBe(1);
    expect(v.volume_ratio_60 as number).toBeLessThan(0.1);
  });
});

describe('no lookahead (check 2)', () => {
  // A deterministic, irregular history of 120 days.
  const n = 120;
  const close = Array.from({ length: n }, (_, i) => 50 + Math.sin(i / 5) * 4 + i * 0.03);
  const high = close.map((c, i) => c + 0.5 + (i % 7) * 0.1);
  const low = close.map((c, i) => c - 0.4 - (i % 5) * 0.1);
  const volume = Array.from({ length: n }, (_, i) => 1000 + ((i * 7919) % 613));
  const at = (d: { close: number[]; high: number[]; low: number[]; volume: number[] }, t: number) =>
    computeDailyFactors('X', reader, { ...d, at: t }, undefined, 0, new Set(PRICE));
  const full = { close, high, low, volume };
  const T = 90;

  it('a. truncation: deleting every day after T leaves days ≤ T unchanged', () => {
    const cut = {
      close: close.slice(0, T + 1),
      high: high.slice(0, T + 1),
      low: low.slice(0, T + 1),
      volume: volume.slice(0, T + 1),
    };
    for (let t = 50; t <= T; t++) {
      const a = at(full, t);
      const b = at(cut, t);
      expect(b.abnormal_volume).toBe(a.abnormal_volume);
      expect(b.close_location).toBe(a.close_location);
    }
  });
  it('b. poisoning: scaling every bar after T leaves days ≤ T unchanged', () => {
    const k = (i: number, x: number, f: number) => (i > T ? x * f : x);
    const poisoned = {
      close: close.map((x, i) => k(i, x, 3.7)),
      high: high.map((x, i) => k(i, x, 5.1)),
      low: low.map((x, i) => k(i, x, 0.2)),
      volume: volume.map((x, i) => k(i, x, 41)),
    };
    for (let t = 50; t <= T; t++) {
      expect(at(poisoned, t).abnormal_volume).toBe(at(full, t).abnormal_volume);
      expect(at(poisoned, t).close_location).toBe(at(full, t).close_location);
    }
    // The poison does reach a later day, so the test can fail.
    expect(at(poisoned, T + 1).abnormal_volume).not.toBe(at(full, T + 1).abnormal_volume);
  });
  it("c. own-day exclusion: day T's volume moves only the numerator", () => {
    const median = priorVolumeMedian(volume, T) as number;
    for (const f of [0, 0.5, 3, 1e6]) {
      const changed = volume.map((x, i) => (i === T ? x * f : x));
      expect(priorVolumeMedian(changed, T)).toBe(median);
      expect(abnormalVolume(changed, T)).toBeCloseTo(((volume[T] as number) * f) / median, 9);
    }
  });
  it("c. window edges: T−50 is in the window, T−51 is not, and T is in T+1's", () => {
    const big = (i: number) => volume.map((x, j) => (j === i ? 1e9 : x));
    const small = (i: number) => volume.map((x, j) => (j === i ? 0 : x));
    // Moving one value from the bottom to the top of the window can shift the median; check both ways.
    const movesT = (v: number[]) => priorVolumeMedian(v, T) !== priorVolumeMedian(volume, T);
    expect(movesT(big(T - 51)) || movesT(small(T - 51))).toBe(false);
    expect(movesT(big(T - 50)) || movesT(small(T - 50))).toBe(true);
    const movesNext = (v: number[]) =>
      priorVolumeMedian(v, T + 1) !== priorVolumeMedian(volume, T + 1);
    expect(movesNext(big(T)) || movesNext(small(T))).toBe(true);
  });
});
