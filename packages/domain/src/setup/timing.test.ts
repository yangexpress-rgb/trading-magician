import { describe, expect, it } from 'vitest';
import { storeNightDue } from '../market-store/update-watch';
import { nextDue, whenText } from './schedule';
import {
  clockPlus,
  inNightWindow,
  nightMinute,
  nyClockOf,
  readStudioTiming,
  STUDIO_TIMING_DEFAULTS,
  storeUpdateDueAt,
  timingProblems,
} from './timing';

const t = (over: Partial<typeof STUDIO_TIMING_DEFAULTS>) => ({
  ...STUDIO_TIMING_DEFAULTS,
  ...over,
});

describe('Studio timing (N949)', () => {
  it('orders one night from noon to noon', () => {
    expect(nightMinute('20:15')).toBeLessThan(nightMinute('23:59'));
    expect(nightMinute('23:59')).toBeLessThan(nightMinute('02:00'));
    expect(nightMinute('02:00')).toBeLessThan(nightMinute('08:15'));
    expect(inNightWindow('03:30', '22:00', '05:00')).toBe(true);
    expect(inNightWindow('05:00', '22:00', '05:00')).toBe(false);
    expect(inNightWindow('21:59', '22:00', '05:00')).toBe(false);
    expect(clockPlus('23:30', 90)).toBe('01:00');
  });

  it('accepts the defaults and Yong’s 2 AM / 3 AM example', () => {
    expect(timingProblems(STUDIO_TIMING_DEFAULTS)).toEqual([]);
    expect(
      timingProblems(t({ eveningAt: '02:00', nightAt: '03:00', intradayUntil: '07:00' })),
    ).toEqual([]);
  });

  it('refuses times that break the order or the morning', () => {
    expect(timingProblems(t({ eveningAt: '20:00' }))).toHaveLength(1);
    expect(timingProblems(t({ nightAt: '04:00', intradayUntil: '07:30' }))).toHaveLength(1);
    // Evening less than an hour before night.
    expect(timingProblems(t({ eveningAt: '21:30' }))).toHaveLength(1);
    // Night after evening is required: evening at 3 AM with night at 2 AM.
    expect(timingProblems(t({ eveningAt: '03:00', nightAt: '02:00' })).length).toBeGreaterThan(0);
    // The refresh window must leave the chain two hours.
    expect(
      timingProblems(t({ nightAt: '03:00', eveningAt: '01:00', intradayUntil: '04:30' })),
    ).toHaveLength(1);
    expect(timingProblems(t({ intradayUntil: '08:00' }))).toHaveLength(1);
  });

  it('reads a bad or partial setting as the defaults', () => {
    expect(readStudioTiming(null)).toEqual(STUDIO_TIMING_DEFAULTS);
    expect(readStudioTiming({ nightAt: '23:00' })).toEqual(t({ nightAt: '23:00' }));
    expect(readStudioTiming({ nightAt: '05:00' })).toEqual(STUDIO_TIMING_DEFAULTS);
    expect(readStudioTiming({ nightAt: 'soon' })).toEqual(STUDIO_TIMING_DEFAULTS);
  });

  it('moves the store’s due time with a late night', () => {
    expect(storeUpdateDueAt(STUDIO_TIMING_DEFAULTS)).toBe('06:00');
    expect(storeUpdateDueAt(t({ nightAt: '02:00' }))).toBe('06:00');
    expect(storeUpdateDueAt(t({ nightAt: '03:00' }))).toBe('06:00');
    expect(storeUpdateDueAt(t({ nightAt: '03:00', eveningAt: '01:00' }))).toBe('06:00');
  });

  it('files a night started after midnight under the evening before', () => {
    // Wed Dec 30 2026, 7:00 AM New York: the night of Tue Dec 29 is due.
    const now = new Date('2026-12-30T12:00:00Z');
    const late = storeNightDue(now, t({ eveningAt: '01:00', nightAt: '02:00' }));
    expect(late.day).toBe('2026-12-30');
    expect(late.through).toBe('2026-12-29');
    expect(late.from).toBe('2026-12-30T07:00:00.000Z');
    const usual = storeNightDue(now);
    expect(usual.from).toBe('2026-12-30T03:00:00.000Z');
    expect(
      whenText({ kind: 'nightly' }, now, t({ eveningAt: '01:00', nightAt: '02:00' })),
    ).toContain('2:00 AM');
    // At 11 PM, the next 2 AM start is three hours on.
    const eleven = new Date('2026-12-30T04:00:00Z');
    expect(
      nextDue({ kind: 'nightly' }, eleven, null, t({ eveningAt: '01:00', nightAt: '02:00' })),
    ).toBe(Date.parse('2026-12-30T07:00:00Z'));
  });

  it('reads New York’s clock across the March change', () => {
    // Sun Mar 14 2027: 2:00 AM does not exist; 1:59 EST is followed by 3:00 EDT.
    expect(nyClockOf(new Date('2027-03-14T06:59:00Z'))).toBe('01:59');
    expect(nyClockOf(new Date('2027-03-14T07:00:00Z'))).toBe('03:00');
  });
});
