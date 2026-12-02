import { regularSession, tradingDays } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import {
  areaPaths,
  moodDays,
  moodWindow,
  parseHidden,
  rebase,
  steppedPath,
  vixScale,
  zoneRuns,
  type MoodDay,
} from './mood-chart';
import type { Bar } from './research-text';

/** A daily bar as the app serves it: starting at the session open. */
const bar = (date: string, close: number): Bar => ({
  t: Date.parse(regularSession(date)?.open as string),
  open: close,
  high: close,
  low: close,
  close,
  volume: 0,
});

const DAYS = tradingDays('2026-11-02', '2026-11-30');

describe('moodDays (brief v0.2 §3)', () => {
  it('keys every series by trading date, with holes left empty and nothing invented', () => {
    const days = moodDays({
      spyAdj: DAYS.map((d, i) => bar(d, 600 + i)),
      spyRaw: DAYS.map((d, i) => bar(d, 602 + i)),
      // QQQ misses Nov 10.
      qqqAdj: DAYS.filter((d) => d !== '2026-11-10').map((d, i) => bar(d, 500 + i)),
      qqqRaw: [],
      vix: DAYS.map((d) => bar(d, 18)),
      // F&G has a gap on Nov 12 and a Thanksgiving point that is not a trading day.
      fng: [
        ...DAYS.filter((d) => d !== '2026-11-12').map((d) => [d, 40] as const),
        ['2026-11-26', 41] as const,
      ],
    });
    expect(days.map((d) => d.date)).toEqual(DAYS);
    expect(days.find((d) => d.date === '2026-11-10')?.qqq).toBeNull();
    expect(days.find((d) => d.date === '2026-11-12')?.fng).toBeNull();
    expect(days[0]?.spy).toEqual({ adj: 600, level: 602 });
    expect(days[0]?.qqq).toEqual({ adj: 500, level: null });
  });
});

const day = (date: string, over: Partial<MoodDay> = {}): MoodDay => ({
  date,
  spy: null,
  qqq: null,
  vix: null,
  fng: null,
  ...over,
});

describe('rebase (check 2)', () => {
  it('starts both lines at 0% on the first day both share', () => {
    const days = [
      day('2026-11-02', { spy: { adj: 100, level: 101 } }),
      day('2026-11-03', { spy: { adj: 110, level: 111 }, qqq: { adj: 50, level: 50 } }),
      day('2026-11-04', { spy: { adj: 121, level: 122 }, qqq: { adj: 45, level: 45 } }),
      day('2026-11-05', { qqq: { adj: 55, level: 55 } }),
    ];
    const r = rebase(days);
    expect(r.baseIndex).toBe(1);
    expect(r.spy).toEqual([null, 0, 10.000000000000009, null]);
    expect(r.qqq[1]).toBe(0);
    expect(r.qqq[2]).toBeCloseTo(-10, 10);
    expect(r.qqq[3]).toBeCloseTo(10, 10);
  });

  it('matches a hand-computed change within 0.01 points', () => {
    const r = rebase([
      day('2026-11-02', { spy: { adj: 587.31, level: 590 }, qqq: { adj: 512.4, level: 513 } }),
      day('2026-11-03', { spy: { adj: 601.77, level: 604 }, qqq: { adj: 498.11, level: 499 } }),
    ]);
    expect(Math.abs((r.spy[1] as number) - 2.4621)).toBeLessThan(0.01);
    expect(Math.abs((r.qqq[1] as number) - -2.7888)).toBeLessThan(0.01);
  });

  it('has no 0% day when the two lines never share one', () => {
    expect(rebase([day('2026-11-02', { spy: { adj: 1, level: 1 } })]).baseIndex).toBeNull();
  });
});

describe('moodWindow', () => {
  const all = tradingDays('2021-06-01', '2026-11-30').map((d) =>
    day(d, { fng: d >= '2021-12-02' ? 50 : null }),
  );
  it('ends on the newest day and spans the range', () => {
    const w = moodWindow(all, '3m');
    expect(w.at(-1)?.date).toBe('2026-11-30');
    expect(w[0]?.date).toBe('2026-08-31');
  });
  it('never starts before the first stored F&G day', () => {
    expect(moodWindow(all, '5y')[0]?.date).toBe('2021-12-02');
  });
});

describe('VIX band scale (check 4)', () => {
  it('spans at least 10 to 40 and widens to the window', () => {
    expect(vixScale([14.2, 22.8, 29.9])).toEqual({ lo: 10, hi: 40 });
    expect(vixScale([18, 45.3, null])).toEqual({ lo: 10, hi: 46 });
    expect(vixScale([9.1, 12])).toEqual({ lo: 9, hi: 40 });
    expect(vixScale([])).toEqual({ lo: 10, hi: 40 });
  });
});

describe('F&G zones and the stepped line', () => {
  const days = [
    day('a', { fng: 10 }),
    day('b', { fng: 20 }),
    day('c', { fng: 30 }),
    day('d'),
    day('e', { fng: 80 }),
  ];
  it('merges runs of one zone and leaves a missing day unshaded', () => {
    expect(zoneRuns(days)).toEqual([
      { from: 0, to: 1, rating: 'extreme fear' },
      { from: 2, to: 2, rating: 'fear' },
      { from: 4, to: 4, rating: 'extreme greed' },
    ]);
  });
  it('holds each value across its day and breaks at a gap', () => {
    const x = (i: number) => i * 10 + 5;
    const y = (v: number) => 100 - v;
    expect(steppedPath([10, 20, null, 80], x, 10, y)).toBe(
      'M0.0,90.0H10.0V80.0H20.0M30.0,20.0H40.0',
    );
  });
  it('fills areas per unbroken run', () => {
    const paths = areaPaths(
      [1, 2, null, 3],
      (i) => i,
      (v) => v,
      9,
    );
    expect(paths).toHaveLength(2);
    expect(paths[1]).toBe('M3.0,3.0L3.0,9.0L3.0,9.0Z');
  });
});

it('reads hidden series back, ignoring anything unknown', () => {
  expect([...parseHidden('qqq,fngShade,bogus')]).toEqual(['qqq', 'fngShade']);
  expect(parseHidden(null).size).toBe(0);
});
