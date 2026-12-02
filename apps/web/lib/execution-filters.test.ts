import { describe, expect, it } from 'vitest';
import {
  addDays,
  hasLinkFilters,
  presetOf,
  presetRange,
  strategyStatusOf,
  todayIn,
} from './execution-filters';

describe('execution filter bar', () => {
  it('knows when a link names a filter', () => {
    expect(hasLinkFilters(new URLSearchParams(''))).toBe(false);
    expect(hasLinkFilters(new URLSearchParams('started=x'))).toBe(false);
    expect(hasLinkFilters(new URLSearchParams('strategy=x'))).toBe(true);
    expect(hasLinkFilters(new URLSearchParams('date=all'))).toBe(true);
    expect(hasLinkFilters(new URLSearchParams('active=today'))).toBe(true);
  });

  it('turns the 1D–All ranges into dates and back (N493)', () => {
    const today = '2026-12-01';
    expect(presetRange('1d', today)).toEqual({ from: today });
    expect(presetRange('1w', today)).toEqual({ from: '2026-11-24' });
    expect(presetRange('ytd', today)).toEqual({ from: '2026-01-01' });
    expect(presetRange('all', today)).toEqual({});
    expect(presetOf({ from: today }, today)).toBe('1d');
    expect(presetOf({ from: today, to: today }, today)).toBe('1d');
    expect(presetOf({}, today)).toBe('all');
    expect(presetOf({ from: '2026-11-02' }, today)).toBe('custom');
    expect(presetOf({ from: '2026-11-30', to: '2026-11-30' }, today)).toBe('custom');
  });

  it('reads dates in the profile time zone', () => {
    const late = new Date('2026-12-02T03:00:00Z');
    expect(todayIn('America/New_York', late)).toBe('2026-12-01');
    expect(todayIn('UTC', late)).toBe('2026-12-02');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('reads the Strategies status', () => {
    expect(strategyStatusOf('paused')).toBe('paused');
    expect(strategyStatusOf('nope')).toBeUndefined();
    expect(strategyStatusOf(null)).toBeUndefined();
  });
});
