import { describe, expect, it } from 'vitest';
import { chartScale, dateTicks, pathOf, pctOf } from './performance-chart';

describe('dateTicks (N521)', () => {
  it('writes the month and year only where they change', () => {
    const dates = [
      '2026-11-05',
      '2026-11-06',
      '2026-11-20',
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
    ];
    expect(dateTicks(dates, 7).map((t) => t.label)).toEqual([
      'Nov 5, 2026',
      '6',
      '20',
      '30',
      'Dec 1',
      '2',
    ]);
  });

  it('spreads at most `max` ticks, first and last included', () => {
    const dates = Array.from({ length: 20 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`);
    const ticks = dateTicks(dates, 5);
    expect(ticks.map((t) => t.index)).toEqual([0, 5, 10, 14, 19]);
    expect(ticks[0]?.at).toBe(0);
    expect(ticks.at(-1)?.at).toBe(1);
  });

  it('writes the year again when it changes', () => {
    expect(dateTicks(['2026-12-31', '2027-01-04'], 7).map((t) => t.label)).toEqual([
      'Dec 31, 2026',
      'Jan 4, 2027',
    ]);
  });
});

describe('chartScale', () => {
  it('fits the series and the reference line in one scale', () => {
    const s = chartScale([110, 120], [100, 100], 600, 200);
    expect(s.y(s.hi)).toBe(0);
    expect(s.y(s.lo)).toBe(200);
    expect(s.lo).toBeLessThan(100);
    expect(pathOf([110, 120], s)).toMatch(/^M0\.0 .* L600\.0 /);
  });
});

describe('pctOf', () => {
  it('is the change over the base, or null without a base', () => {
    expect(pctOf(3741.24, 199997.14 - 0)).toBe(1.87);
    expect(pctOf(5, 0)).toBeNull();
  });
});
