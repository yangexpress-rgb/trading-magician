import { describe, expect, it } from 'vitest';
import { isSpinoffBreak, spinoffBreaks, spinoffScales } from '../src/lab-spinoff';

// TGNA around its 2017-06-01 spin-off, as the feed serves it (adjusted / raw).
const TGNA = [
  ['2017-05-26', 58.25, 23.9],
  ['2017-05-30', 57.86, 23.74],
  ['2017-05-31', 57.86, 23.74],
  ['2017-06-01', 12.47, 15.35],
  ['2017-06-02', 11.93, 14.68],
] as const;

describe('spin-offs the feed adjusts as splits', () => {
  it('flags an adjusted crash with a moderate raw move, not real splits or crashes', () => {
    expect(isSpinoffBreak(12.47 / 57.86, 15.35 / 23.74)).toBe(true); // TGNA
    expect(isSpinoffBreak(30.96 / 199.6, 39.63 / 42.56)).toBe(true); // WRK
    expect(isSpinoffBreak(73.49 / 259.06, 88.77 / 104.3)).toBe(true); // APTV
    expect(isSpinoffBreak(1.01, 0.5)).toBe(false); // a real 2:1 split
    expect(isSpinoffBreak(0.3, 0.3)).toBe(false); // a real crash
  });

  it('finds the break and the feed multiple', () => {
    const series = TGNA.map(([day, close, closeRaw]) => ({ day, close, closeRaw }));
    const breaks = spinoffBreaks(series);
    expect(breaks).toHaveLength(1);
    expect(breaks[0]!.day).toBe('2017-06-01');
    expect(breaks[0]!.index).toBe(3);
    expect(breaks[0]!.volumeFactor).toBe(3);
  });

  it('leaves a move whose feed multiple is not near-whole (a merger, not a split-style adjustment)', () => {
    // POM 2026-10-20: raw +25%, adjusted x0.379, multiple about 3.3.
    const series = [
      { day: '2026-10-19', close: 100, closeRaw: 30 },
      { day: '2026-10-20', close: 37.9, closeRaw: 37.53 },
    ];
    expect(isSpinoffBreak(0.379, 1.251)).toBe(true);
    expect(spinoffBreaks(series)).toHaveLength(0);
  });

  it('scales earlier bars so the break day reads flat and later bars are unchanged', () => {
    const series = TGNA.map(([day, close, closeRaw]) => ({ day, close, closeRaw }));
    const breaks = spinoffBreaks(series);
    const { price, volume } = spinoffScales(series.length, breaks);
    const repaired = series.map((p, i) => p.close * price[i]!);
    expect(repaired[3]! / repaired[2]!).toBeCloseTo(1, 12);
    expect(repaired[1]! / repaired[0]!).toBeCloseTo(57.86 / 58.25, 12);
    expect([...price.slice(3)]).toEqual([1, 1]);
    expect([...volume]).toEqual([3, 3, 3, 1, 1]);
    // Nothing left to repair.
    expect(spinoffBreaks(series.map((p, i) => ({ ...p, close: repaired[i]! })))).toEqual([]);
  });

  it('multiplies factors across two breaks and skips bars without a raw close', () => {
    const series = [
      { day: 'a', close: 100, closeRaw: 50 },
      { day: 'b', close: 20, closeRaw: 40 }, // ×4 break
      { day: 'c', close: 20, closeRaw: null },
      { day: 'd', close: 20, closeRaw: 40 },
      { day: 'e', close: 6, closeRaw: 36 }, // ×3 break
    ];
    const breaks = spinoffBreaks(series);
    expect(breaks.map((b) => b.day)).toEqual(['b', 'e']);
    const { volume } = spinoffScales(series.length, breaks);
    expect([...volume]).toEqual([12, 3, 3, 3, 1]);
  });
});
