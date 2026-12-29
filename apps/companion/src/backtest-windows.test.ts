import { describe, expect, it } from 'vitest';
import {
  backtestClaimGate,
  backtestQuietAt,
  backtestQuietWindows,
  claimBlocked,
  outlookWindows,
  windowAt,
} from './backtest-windows';

/** N817: the Studio keeps back tests clear of the index outlook's windows (New York time). */

const ny = (day: string, hhmm: string, offset = '-05:00') => new Date(`${day}T${hhmm}:00${offset}`);
const hhmm = (t: number, offset = -5) =>
  new Date(t + offset * 3_600_000).toISOString().slice(11, 16);

describe('outlook windows (N817)', () => {
  it('a full day: 08:40–09:30 and 15:20–16:51, clear in the evening', () => {
    const windows = outlookWindows('2026-12-22');
    expect(windows.map((w) => `${hhmm(w.from)}–${hhmm(w.to)}`)).toEqual([
      '08:40–09:30',
      '15:20–16:51',
    ]);
  });

  it('a half day: the afternoon window is 12:20–13:51', () => {
    for (const day of ['2026-11-27', '2026-12-24']) {
      const windows = outlookWindows(day);
      expect(windows.map((w) => `${hhmm(w.from)}–${hhmm(w.to)}`)).toEqual([
        '08:40–09:30',
        '12:20–13:51',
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
    expect(claimBlocked(ny(day, '20:45'))).toBeUndefined();
    expect(claimBlocked(ny(day, '21:30'))).toBeUndefined();
  });

  it('a running back test stops only once a window has opened', () => {
    const day = '2026-12-22';
    expect(windowAt(ny(day, '08:39'))).toBeUndefined();
    expect(windowAt(ny(day, '08:40'))?.name).toBe('pre-open outlook');
    expect(windowAt(ny('2026-12-24', '12:20'))?.name).toBe('overnight outlook and outcome');
  });
});

describe('back tests around the afternoon runs (N947)', () => {
  const day = '2026-12-22';
  const gate = (d: string, t: string, offset?: string) => backtestClaimGate(ny(d, t, offset));

  it('quiet 08:40–09:30, 15:45–16:00 and 16:26–16:46', () => {
    expect(backtestQuietWindows(day).map((w) => `${hhmm(w.from)}–${hhmm(w.to)}`)).toEqual([
      '08:40–09:30',
      '15:45–16:00',
      '16:26–16:46',
    ]);
    expect(
      backtestQuietWindows('2026-07-15').map((w) => `${hhmm(w.from, -4)}–${hhmm(w.to, -4)}`),
    ).toEqual(['08:40–09:30', '15:45–16:00', '16:26–16:46']);
    expect(backtestQuietWindows('2026-12-24').map((w) => `${hhmm(w.from)}–${hhmm(w.to)}`)).toEqual([
      '08:40–09:30',
      '12:45–13:00',
      '13:26–13:46',
    ]);
    expect(backtestQuietWindows('2026-12-26')).toEqual([]);
  });

  it('the morning is unchanged: nothing claimed from 08:20', () => {
    expect(gate(day, '08:19')).toEqual({ shortOnly: false });
    expect(gate(day, '08:20').blocked).toBe('the pre-open outlook window opens soon');
    expect(gate(day, '09:29').blocked).toBe('inside the pre-open outlook window');
    expect(gate(day, '09:30')).toEqual({ shortOnly: false });
  });

  it('short back tests only from 15:00 to 16:51, none just before or inside a quiet window', () => {
    expect(gate(day, '14:59')).toEqual({ shortOnly: false });
    expect(gate(day, '15:00')).toEqual({ shortOnly: true });
    expect(gate(day, '15:39')).toEqual({ shortOnly: true });
    expect(gate(day, '15:40').blocked).toBe('the overnight number window opens soon');
    expect(gate(day, '15:50').blocked).toBe('inside the overnight number window');
    expect(gate(day, '16:00')).toEqual({ shortOnly: true });
    expect(gate(day, '16:20')).toEqual({ shortOnly: true });
    expect(gate(day, '16:21').blocked).toBe('the outcome window opens soon');
    expect(gate(day, '16:45').blocked).toBe('inside the outcome window');
    expect(gate(day, '16:46')).toEqual({ shortOnly: true });
    expect(gate(day, '16:51')).toEqual({ shortOnly: false });
    expect(gate('2026-12-26', '15:50')).toEqual({ shortOnly: false });
    expect(gate('2026-12-24', '12:00')).toEqual({ shortOnly: true });
    expect(gate('2026-12-24', '15:30')).toEqual({ shortOnly: false });
  });

  it('a running back test is handed back only inside a quiet window', () => {
    expect(backtestQuietAt(ny(day, '15:44'))).toBeUndefined();
    expect(backtestQuietAt(ny(day, '15:45'))?.name).toBe('overnight number');
    expect(backtestQuietAt(ny(day, '16:10'))).toBeUndefined();
    expect(backtestQuietAt(ny(day, '16:26'))?.name).toBe('outcome');
    expect(backtestQuietAt(ny(day, '08:40'))?.name).toBe('pre-open outlook');
  });

  it("the other jobs keep the outlook's wider windows", () => {
    expect(claimBlocked(ny(day, '16:10'))).toBe('inside the overnight outlook and outcome window');
    expect(windowAt(ny(day, '16:10'))?.name).toBe('overnight outlook and outcome');
  });
});
