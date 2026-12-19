import { describe, expect, it } from 'vitest';
import { isTradingDay, weekday } from '../market/calendar';
import { isQuarterlyOpex, MACRO_EVENTS, macroEventsOn, monthlyOpex } from './macro-events';

describe('macro release table (index outlook §5)', () => {
  it('has every scheduled release a year, with the 2020 cuts and the 2025 shutdown gaps', () => {
    const count = (year: string, kind: string) =>
      MACRO_EVENTS.filter((e) => e.day.startsWith(year) && e.kind === kind).length;
    for (let y = 2016; y <= 2026; y++) {
      const year = String(y);
      expect(count(year, 'FOMC')).toBe(y === 2020 ? 9 : 8);
      expect(count(year, 'CPI')).toBe(y === 2025 ? 11 : 12);
      expect(count(year, 'NFP')).toBe(y === 2025 ? 11 : 12);
    }
    expect(count('2027', 'FOMC')).toBe(7);
    expect(macroEventsOn('2027-10-27')).toEqual([]);
    expect(macroEventsOn('2020-03-15')).toEqual([
      { day: '2020-03-15', kind: 'FOMC', time: '17:00', note: 'unscheduled cut, Sunday' },
    ]);
  });

  it('is in date order, one release of a kind a day, on trading days unless noted', () => {
    const days = MACRO_EVENTS.map((e) => e.day);
    expect([...days].sort()).toEqual(days);
    const keys = MACRO_EVENTS.map((e) => `${e.day}|${e.kind}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(MACRO_EVENTS.filter((e) => !e.note && !isTradingDay(e.day)).map((e) => e.day)).toEqual(
      [],
    );
  });

  it('puts options expiry on the third Friday, or the day before when the market is closed', () => {
    expect(monthlyOpex(2026, 12)).toBe('2026-12-18');
    expect(monthlyOpex(2025, 4)).toBe('2025-04-17'); // Good Friday
    expect(monthlyOpex(2016, 1)).toBe('2016-01-15');
    for (let m = 1; m <= 12; m++) expect([4, 5]).toContain(weekday(monthlyOpex(2024, m)));
    expect(isQuarterlyOpex('2026-12-18')).toBe(true);
    expect(isQuarterlyOpex('2026-11-20')).toBe(false);
  });

  it('marks the two unscheduled 2020 cuts, which the outlook leaves out of its features', () => {
    const unscheduled = MACRO_EVENTS.filter((e) => e.note?.startsWith('unscheduled'));
    expect(unscheduled.map((e) => [e.day, e.kind])).toEqual([
      ['2020-03-03', 'FOMC'],
      ['2020-03-15', 'FOMC'],
    ]);
    // 2020's scheduled March 18 meeting was replaced by the Sunday cut: seven scheduled statements.
    const scheduled2020 = MACRO_EVENTS.filter(
      (e) => e.kind === 'FOMC' && e.day.startsWith('2020') && !unscheduled.includes(e),
    );
    expect(scheduled2020).toHaveLength(7);
  });
});
