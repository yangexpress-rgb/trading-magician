import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { checkIndicatorParams, getIndicator, resolveIndicatorParams } from '../strategy/catalog';
import type { Bar } from './bars';
import { indicatorSeries, streak, STREAK_MAX_BARS } from './indicators';

/**
 * The streak measure (streak brief 2026-12-27, N920): hand fixtures on
 * synthetic bars. Each row is a close and the streak expected at that bar.
 */

const ds = (xs: readonly number[]) => xs.map((x) => new Decimal(x));
const nums = (vs: (Decimal | undefined)[]) =>
  vs.map((v) => (v === undefined ? null : v.toNumber()));

/** Bars at the given UTC starts, each `minutes` long, closing at the given closes. */
function barsAt(starts: readonly string[], closes: readonly number[], minutes: number): Bar[] {
  return starts.map((start, i) => {
    const c = new Decimal(closes[i] ?? 0);
    return {
      start,
      end: new Date(Date.parse(start) + minutes * 60_000).toISOString(),
      open: c,
      high: c,
      low: c,
      close: c,
      volume: new Decimal(1000),
    };
  });
}

const STREAK = getIndicator('STREAK')!;
const series = (bars: readonly Bar[], params: Record<string, number | string>) =>
  nums(indicatorSeries('STREAK', resolveIndicatorParams(STREAK, params), bars, 'close'));

describe('streak: plain streaks at minPct 0', () => {
  //            bar:   1    2    3    4    5    6    7    8    9
  const closes = [100, 99, 98, 97, 98, 99, 100, 101, 100];
  it('down: counts consecutive lower closes, 0 on an up bar, no value on the first bar', () => {
    expect(nums(streak(ds(closes), 'down', 0))).toEqual([null, 1, 2, 3, 0, 0, 0, 0, 1]);
  });
  it('up: counts consecutive higher closes', () => {
    expect(nums(streak(ds(closes), 'up', 0))).toEqual([null, 0, 0, 0, 1, 2, 3, 4, 0]);
  });
  it('minPct 0 is plain consecutive up/down closes, any size of move', () => {
    const tiny = [100, 99.999, 99.998, 99.997];
    expect(nums(streak(ds(tiny), 'down', 0))).toEqual([null, 1, 2, 3]);
  });
});

describe('streak: minPct > 0', () => {
  it('a bar that moves the right way but less than minPct breaks the streak', () => {
    // −1%, −1%, −0.5% (too small), −1%, −1%, −1%
    const closes = [100, 99, 98.01, 97.52, 96.5448, 95.579352, 94.62355848];
    expect(nums(streak(ds(closes), 'down', 1))).toEqual([null, 1, 2, 0, 1, 2, 3]);
    // At minPct 0 the small bar still counts.
    expect(nums(streak(ds(closes), 'down', 0))).toEqual([null, 1, 2, 3, 4, 5, 6]);
  });
  it('exactly minPct counts (close ≥ prevClose × (1 + minPct/100))', () => {
    expect(nums(streak(ds([100, 102, 104.04]), 'up', 2))).toEqual([null, 1, 2]);
    expect(nums(streak(ds([100, 101.99]), 'up', 2))).toEqual([null, 0]);
    expect(nums(streak(ds([100, 98, 96.04]), 'down', 2))).toEqual([null, 1, 2]);
    expect(nums(streak(ds([100, 98.01]), 'down', 2))).toEqual([null, 0]);
  });
});

describe('streak: a flat bar', () => {
  it('counts toward neither streak and breaks both', () => {
    const down = [100, 99, 98, 98, 97];
    expect(nums(streak(ds(down), 'down', 0))).toEqual([null, 1, 2, 0, 1]);
    expect(nums(streak(ds(down), 'up', 0))).toEqual([null, 0, 0, 0, 0]);
    const up = [100, 101, 102, 102, 103];
    expect(nums(streak(ds(up), 'up', 0))).toEqual([null, 1, 2, 0, 1]);
    expect(nums(streak(ds(up), 'down', 0))).toEqual([null, 0, 0, 0, 0]);
  });
});

describe('streak: counts bars, not calendar time', () => {
  it('a weekend and a holiday between bars do not break it', () => {
    // Thu Jan 15, Fri Jan 16, (weekend + Mon Jan 19 MLK holiday), Tue Jan 20, Wed Jan 21 2026.
    const days = ['2026-01-15', '2026-01-16', '2026-01-20', '2026-01-21'].map(
      (d) => `${d}T14:30:00.000Z`,
    );
    const bars = barsAt(days, [100, 99, 98, 97], 390);
    expect(series(bars, { direction: 'down', minPct: 0 })).toEqual([null, 1, 2, 3]);
  });
  it('a missing bar is simply not counted', () => {
    // 10:30 is missing from the hourly bars: 9:30, 11:30, 12:30 still count as a run of three.
    const hours = ['14:30', '16:30', '17:30', '18:30'].map((h) => `2026-03-02T${h}:00.000Z`);
    const bars = barsAt(hours, [100, 99, 98, 97], 60);
    expect(series(bars, { direction: 'down', minPct: 0 })).toEqual([null, 1, 2, 3]);
  });
});

describe('streak: period-agnostic', () => {
  it('reads hourly bars exactly as it reads daily bars with the same closes', () => {
    const closes = [100, 99, 98, 97, 98, 97.5, 96, 95];
    const hourly = barsAt(
      closes.map((_, i) => new Date(Date.UTC(2026, 2, 2, 14, 30) + i * 3_600_000).toISOString()),
      closes,
      60,
    );
    const daily = barsAt(
      ['02', '03', '04', '05', '06', '09', '10', '11'].map((d) => `2026-03-${d}T14:30:00.000Z`),
      closes,
      390,
    );
    const oneMinute = barsAt(
      closes.map((_, i) => new Date(Date.UTC(2026, 2, 2, 14, 30) + i * 60_000).toISOString()),
      closes,
      1,
    );
    const expected = [null, 1, 2, 3, 0, 1, 2, 3];
    expect(series(hourly, { direction: 'down', minPct: 0 })).toEqual(expected);
    expect(series(daily, { direction: 'down', minPct: 0 })).toEqual(expected);
    expect(series(oneMinute, { direction: 'down', minPct: 0 })).toEqual(expected);
    // With a 1% minimum the 98 → 97.5 hour (−0.51%) breaks it; 97.5 → 96 (−1.54%) restarts it.
    expect(series(hourly, { direction: 'down', minPct: 1 })).toEqual([null, 1, 2, 3, 0, 0, 1, 2]);
  });
});

describe('streak: history and limits', () => {
  it('has no value without a previous close, so a condition on it is false, never an error', () => {
    expect(nums(streak(ds([100]), 'down', 0))).toEqual([null]);
    expect(nums(streak([], 'down', 0))).toEqual([]);
  });
  it(`counts up to ${STREAK_MAX_BARS} bars`, () => {
    const closes = Array.from({ length: STREAK_MAX_BARS + 20 }, (_, i) => 1000 - i);
    const out = nums(streak(ds(closes), 'down', 0));
    expect(out[STREAK_MAX_BARS]).toBe(STREAK_MAX_BARS);
    expect(out.at(-1)).toBe(STREAK_MAX_BARS);
    // Loading the indicator's lookback is enough to reach the cap.
    expect(STREAK.lookback({})).toBe(STREAK_MAX_BARS + 1);
  });
  it('checks its params: direction up/down, minPct from 0 to 100', () => {
    expect(checkIndicatorParams(STREAK, { direction: 'down', minPct: 0 })).toEqual([]);
    expect(checkIndicatorParams(STREAK, { direction: 'up', minPct: 0.5 })).toEqual([]);
    expect(checkIndicatorParams(STREAK, { direction: 'sideways', minPct: 0 })).toHaveLength(1);
    expect(checkIndicatorParams(STREAK, { direction: 'down', minPct: -1 })).toHaveLength(1);
  });
});
