import { describe, expect, it } from 'vitest';
import {
  hourlyExtras,
  LAB_HOURLY_DAILY,
  labHourlyColumns,
  labIntradayColumns,
  priorDayIndex,
} from './hourly';
import { LAB_MARKET, LAB_RANKED, labColumns } from './library';

describe('hourly columns (N913)', () => {
  it('keeps the daily library in hours, adds the hour, the move since the open and yesterday', () => {
    const cols = labHourlyColumns();
    const own = labColumns().filter((c) => c.kind === 'own');
    expect(cols.slice(0, own.length).map((c) => c.key)).toEqual(own.map((c) => c.key));
    expect(cols[own.length]?.key).toBe('hour');
    expect(cols[own.length + 1]?.key).toBe('since_open');
    expect(cols.filter((c) => c.key.startsWith('day:'))).toHaveLength(LAB_HOURLY_DAILY.length);
    expect(cols.filter((c) => c.kind === 'rank')).toHaveLength(LAB_RANKED.length);
    expect(cols.filter((c) => c.kind === 'market')).toHaveLength(LAB_MARKET.length);
    expect(new Set(cols.map((c) => c.key)).size).toBe(cols.length);
    expect(cols.find((c) => c.key === 'mkt:VIX:level')?.label).toMatch(/yesterday/);
  });

  it('lays 5-minute columns out the same way, the bar of the day for the hour (N915)', () => {
    const hour = labHourlyColumns();
    const five = labIntradayColumns('5m');
    expect(five.map((c) => c.key)).toEqual(hour.map((c) => (c.key === 'hour' ? 'bar' : c.key)));
    expect(five.find((c) => c.key === 'ret[n=1]')?.label).toMatch(/5-minute bars/);
    expect(hour.find((c) => c.key === 'ret[n=1]')?.label).toMatch(/hourly bars/);
  });

  it("works out the hour and the move since the day's first open", () => {
    const x = hourlyExtras({
      days: ['2024-06-10', '2024-06-10', '2024-06-11'],
      slot: [0, 1, 0],
      open: Float64Array.from([100, 101, 50]),
      close: Float64Array.from([101, 110, 55]),
    });
    expect([...x.hour]).toEqual([1, 2, 1]);
    expect(x.sinceOpen[0]).toBeCloseTo(0.01);
    expect(x.sinceOpen[1]).toBeCloseTo(0.1);
    expect(x.sinceOpen[2]).toBeCloseTo(0.1);
  });

  it('lets a bar read only the daily rows of days before its own', () => {
    expect([
      ...priorDayIndex(
        ['2024-06-10', '2024-06-10', '2024-06-11', '2024-06-13'],
        ['2024-06-07', '2024-06-10', '2024-06-11', '2024-06-12'],
      ),
    ]).toEqual([0, 0, 1, 3]);
    expect([...priorDayIndex(['2024-06-07'], ['2024-06-07'])]).toEqual([-1]);
  });
});
