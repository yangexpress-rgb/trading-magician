import { describe, expect, it } from 'vitest';
import { rangeDates, rangeOf } from './performance-ranges';

describe('Performance quick date ranges (N491)', () => {
  const today = '2026-12-02';

  it('sets From one period back and leaves To open', () => {
    expect(rangeDates('1d', today)).toEqual({ from: today, to: undefined });
    expect(rangeDates('1w', today)).toEqual({ from: '2026-11-25', to: undefined });
    expect(rangeDates('1m', today).from).toBe('2026-11-02');
    expect(rangeDates('3m', today).from).toBe('2026-09-02');
    expect(rangeDates('6m', today).from).toBe('2026-06-02');
    expect(rangeDates('ytd', today).from).toBe('2026-01-01');
    expect(rangeDates('1y', today).from).toBe('2025-12-02');
    expect(rangeDates('all', today)).toEqual({ from: undefined, to: undefined });
  });

  it('keeps the last day of a shorter month and crosses year ends', () => {
    expect(rangeDates('1m', '2026-03-31').from).toBe('2026-02-28');
    expect(rangeDates('3m', '2026-01-15').from).toBe('2025-10-15');
    expect(rangeDates('1w', '2026-01-03').from).toBe('2025-12-27');
    expect(rangeDates('1y', '2028-02-29').from).toBe('2027-02-28');
  });

  it('presses the range the dates match, none for a hand-picked range', () => {
    expect(rangeOf({}, today)).toBe('all');
    expect(rangeOf({ from: '2026-11-02' }, today)).toBe('1m');
    expect(rangeOf({ from: '2026-01-01' }, today)).toBe('ytd');
    expect(rangeOf({ from: '2026-11-02', to: today }, today)).toBeUndefined();
    expect(rangeOf({ from: '2026-10-10' }, today)).toBeUndefined();
  });
});
