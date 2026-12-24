import { describe, expect, it } from 'vitest';
import { claimBlocked, outlookWindows, windowAt } from './backtest-windows';

/** N817: the Studio keeps back tests clear of the index outlook's windows (New York time). */

const ny = (day: string, hhmm: string, offset = '-05:00') => new Date(`${day}T${hhmm}:00${offset}`);
const hhmm = (t: number, offset = -5) =>
  new Date(t + offset * 3_600_000).toISOString().slice(11, 16);

describe('outlook windows (N817)', () => {
  it('a full day: 08:40–09:30, 15:20–16:51 and 21:00–21:50', () => {
    const windows = outlookWindows('2026-12-22');
    expect(windows.map((w) => `${hhmm(w.from)}–${hhmm(w.to)}`)).toEqual([
      '08:40–09:30',
      '15:20–16:51',
      '21:00–21:50',
    ]);
  });

  it('a half day: the afternoon window is 12:20–13:51', () => {
    for (const day of ['2026-11-27', '2026-12-24']) {
      const windows = outlookWindows(day);
      expect(windows.map((w) => `${hhmm(w.from)}–${hhmm(w.to)}`)).toEqual([
        '08:40–09:30',
        '12:20–13:51',
        '21:00–21:50',
      ]);
    }
    // 15:30 on a half day is clear; it is not on a full day.
    expect(claimBlocked(ny('2026-12-24', '15:30'))).toBeUndefined();
    expect(claimBlocked(ny('2026-12-22', '15:30'))).toBe(
      'inside the overnight outlook and outcome window',
    );
  });

  it('follows summer time', () => {
    const windows = outlookWindows('2026-07-15');
    expect(windows.map((w) => `${hhmm(w.from, -4)}–${hhmm(w.to, -4)}`)).toEqual([
      '08:40–09:30',
      '15:20–16:51',
      '21:00–21:50',
    ]);
  });

  it('no windows when the market is shut', () => {
    expect(outlookWindows('2026-12-25')).toEqual([]);
    expect(outlookWindows('2026-12-26')).toEqual([]);
    expect(claimBlocked(ny('2026-12-26', '09:10'))).toBeUndefined();
  });

  it('no claim from 20 minutes before a window to its end', () => {
    const day = '2026-12-22';
    expect(claimBlocked(ny(day, '08:19'))).toBeUndefined();
    expect(claimBlocked(ny(day, '08:20'))).toBe('the pre-open outlook window opens soon');
    expect(claimBlocked(ny(day, '09:29'))).toBe('inside the pre-open outlook window');
    expect(claimBlocked(ny(day, '09:30'))).toBeUndefined();
    expect(claimBlocked(ny(day, '15:00'))).toBe(
      'the overnight outlook and outcome window opens soon',
    );
    expect(claimBlocked(ny(day, '16:51'))).toBeUndefined();
    expect(claimBlocked(ny(day, '20:45'))).toBe('the evening outlook window opens soon');
    expect(claimBlocked(ny(day, '21:49'))).toBe('inside the evening outlook window');
    expect(claimBlocked(ny(day, '21:50'))).toBeUndefined();
  });

  it('a running back test stops only once a window has opened', () => {
    const day = '2026-12-22';
    expect(windowAt(ny(day, '08:39'))).toBeUndefined();
    expect(windowAt(ny(day, '08:40'))?.name).toBe('pre-open outlook');
    expect(windowAt(ny('2026-12-24', '12:20'))?.name).toBe('overnight outlook and outcome');
  });
});
