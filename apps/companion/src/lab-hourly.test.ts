import { describe, expect, it } from 'vitest';
import { checkDays, hourSlot, hoursIn, scaleHours } from './lab-hourly';

const bar = (start: string, close: number) => ({
  start,
  open: close - 1,
  high: close + 1,
  low: close - 2,
  close,
  volume: 1_000,
});

describe('hourly bars (N907)', () => {
  it('numbers the clock hours of the regular session, 9:30–10:00 first', () => {
    expect(hourSlot('2024-06-10T13:30:00.000Z')).toBe(0); // 9:30 EDT
    expect(hourSlot('2024-06-10T14:00:00.000Z')).toBe(1);
    expect(hourSlot('2024-06-10T19:00:00.000Z')).toBe(6); // 15:00 EDT
    expect(hourSlot('2024-01-10T14:30:00.000Z')).toBe(0); // 9:30 EST
  });

  it('counts seven hours on a full day and four on a 13:00 close', () => {
    expect(hoursIn('2024-06-10')).toBe(7);
    expect(hoursIn('2024-11-29')).toBe(4); // the day after Thanksgiving
    expect(hoursIn('2024-06-08')).toBe(0); // a Saturday
  });

  it("scales a day's hours by that day's daily factors and drops days lab.bar lacks", () => {
    const rows = scaleHours(
      [bar('2024-06-10T13:30:00.000Z', 100), bar('2024-06-11T13:30:00.000Z', 50)],
      new Map([['2024-06-10', { price: 0.5, volume: 2 }]]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      day: '2024-06-10',
      slot: 0,
      close: 50,
      open: 49.5,
      volume: 2_000,
      closeRaw: 100,
      volumeRaw: 1_000,
    });
  });

  it("checks each day's last hour against the daily close as traded", () => {
    const hours = Array.from({ length: 7 }, (_, i) =>
      bar(
        new Date(
          Date.parse('2024-06-10T13:30:00.000Z') + (i === 0 ? 0 : i * 3_600_000 - 1_800_000),
        ).toISOString(),
        100 + i,
      ),
    );
    const rows = scaleHours(hours, new Map([['2024-06-10', { price: 1, volume: 1 }]]));
    expect(rows.map((r) => r.slot)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(checkDays('X', rows, new Map([['2024-06-10', { closeRaw: 106 }]]))).toMatchObject({
      days: 1,
      matched: 1,
      short: 0,
    });
    const off = checkDays('X', rows.slice(0, 6), new Map([['2024-06-10', { closeRaw: 106 }]]));
    expect(off).toMatchObject({ days: 1, matched: 0, short: 1 });
    expect(off.worst[0]).toMatchObject({ symbol: 'X', day: '2024-06-10', daily: 106 });
  });
});
