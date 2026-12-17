import { describe, expect, it } from 'vitest';
import type { LabBarSeries } from './library';
import { computeMlLabels } from './ml-labels';

function series(n: number, seed = 1): LabBarSeries {
  let x = seed;
  const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const close = new Float64Array(n);
  const open = new Float64Array(n);
  const high = new Float64Array(n);
  const low = new Float64Array(n);
  let p = 100;
  for (let i = 0; i < n; i++) {
    open[i] = p * (1 + 0.005 * rnd());
    p = open[i]! * (1 + 0.02 * rnd());
    close[i] = p;
    high[i] = Math.max(open[i]!, close[i]!) * (1 + 0.01 * Math.abs(rnd()));
    low[i] = Math.min(open[i]!, close[i]!) * (1 - 0.01 * Math.abs(rnd()));
  }
  const days = Array.from({ length: n }, (_, i) => `2020-01-${String(i + 1).padStart(2, '0')}`);
  return {
    days,
    open,
    high,
    low,
    close,
    volume: new Float64Array(n).fill(1),
    closeRaw: close,
    volumeRaw: close,
  };
}

describe('ML labels (spec §9)', () => {
  it('enters at the next open and ends 5 and 10 bars later', () => {
    const s = series(30);
    const rows = computeMlLabels(s);
    expect(rows).toHaveLength(20); // a row only once bar t+10 exists
    const r = rows[3]!;
    expect(r.fwd5).toBeCloseTo(s.close[8]! / s.open[4]! - 1, 15);
    expect(r.fwd10).toBeCloseTo(s.close[13]! / s.open[4]! - 1, 15);
    expect([r.end5, r.end10]).toEqual([s.days[8], s.days[13]]);
  });

  it('uses nothing on or before the close of t (spec §12.5)', () => {
    const s = series(30);
    const before = computeMlLabels(s);
    const t = 12;
    for (let i = 0; i <= t; i++) {
      s.close[i] = s.close[i]! * 3;
      s.high[i] = s.high[i]! * 3;
      s.low[i] = s.low[i]! * 0.2;
      s.open[i] = s.open[i]! * 2;
    }
    const after = computeMlLabels(s);
    expect(after.find((r) => r.index === t)).toEqual(before.find((r) => r.index === t));
  });

  it('decides the barrier by which is touched first, a day touching both as −3% first', () => {
    const s = series(12);
    const flat = (k: number, h: number, l: number) => {
      s.open[k] = 100;
      s.close[k] = 100;
      s.high[k] = h;
      s.low[k] = l;
    };
    for (let k = 1; k <= 11; k++) flat(k, 100.5, 99.5);
    flat(3, 103.2, 99.5);
    expect(computeMlLabels(s)[0]!.hit).toBe(1);
    flat(2, 100.5, 96.9);
    expect(computeMlLabels(s)[0]!.hit).toBe(0);
    for (let k = 1; k <= 11; k++) flat(k, 100.5, 99.5);
    flat(4, 103.5, 96.5);
    expect(computeMlLabels(s)[0]!.hit).toBe(0);
    for (let k = 1; k <= 11; k++) flat(k, 100.5, 99.5);
    expect(Number.isNaN(computeMlLabels(s)[0]!.hit)).toBe(true);
  });
});
