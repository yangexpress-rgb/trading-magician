import { isTradingDay } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import {
  STRAY_PRINTS,
  strayPrintsOf,
  withoutStrays,
  type StraySide,
  correctedDay,
} from './stray-prints';

const cents = (x: number) => Math.round(x * 100) / 100;

describe('daily prices no trade of the session made (N915)', () => {
  it('lists each price of a trading day once, by symbol and day, a close from 1% off', () => {
    const keys = STRAY_PRINTS.map(([s, d, side]) => `${s} ${d} ${side}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual([...keys].sort());
    for (const [symbol, day, side, off] of STRAY_PRINTS) {
      const least = side !== 'close' ? 0.0005 : symbol === 'SPY' ? 0.0075 : 0.0099;
      expect(side === 'close' ? Math.abs(off - 1) : off - 1, symbol).toBeGreaterThan(least);
      expect(isTradingDay(day), `${symbol} ${day}`).toBe(true);
    }
  });

  const fix = (bar: [number, number, number, number], ...wrong: [StraySide, number][]) => {
    const [o, h, l, c] = bar;
    const list = wrong.map(([side, off]) => ['X', '2024-06-10', side, off] as const);
    const f = withoutStrays({ o, h, l, c }, list, cents);
    return [f.o, f.h, f.l, f.c];
  };

  it('brings NVIDIA’s high of its split day back to the minutes’ own', () => {
    const [stray] = strayPrintsOf('NVDA')?.get('2024-06-10') ?? [];
    expect(stray?.[2]).toBe('high');
    expect(fix([120.37, 195.95, 117.01, 121.79], ['high', stray?.[3] as number])).toEqual([
      120.37, 123.1, 117.01, 121.79,
    ]);
  });

  it('puts the closing auction’s price in place of a late trade, inside the day’s range', () => {
    // The late trade was the day's high too.
    expect(fix([10, 12, 9, 12], ['close', 1.25], ['high', 1.16])).toEqual([10, 10.34, 9, 9.6]);
    // The auction printed a little under every minute: the range takes it in.
    expect(fix([10, 11, 9.65, 12], ['close', 1.25])).toEqual([10, 11, 9.6, 9.6]);
    // Nowhere near the day's range: the feed has another bar now.
    expect(fix([10, 11, 9.5, 10], ['close', 1.25])).toEqual([10, 11, 9.5, 10]);
  });

  it('keeps the open and close inside the range, and leaves a bar the feed has corrected', () => {
    // An auction print a little above every minute: the high is the open.
    expect(fix([100.5, 110, 99, 100], ['high', 1.1])[1]).toBe(100.5);
    expect(fix([100.5, 101, 90, 100], ['low', 1.112])[2]).toBe(100);
    // The feed's own correction came in: taking it off again would cut into the day's prices.
    expect(fix([120.37, 123.1, 117.01, 121.79], ['high', 1.59])[1]).toBe(123.1);
    expect(fix([100.5, 101, 99, 100], ['low', 1.112])[2]).toBe(99);
  });
});

describe('one raw bar as served (N917)', () => {
  it('takes a listed day’s stray close off and leaves every other bar alone', () => {
    const bar = { o: 100, h: 110, l: 95, c: 104.4589, v: 5 };
    expect(correctedDay('ADS', '2020-03-09', bar)).toMatchObject({ c: 100, v: 5 });
    expect(correctedDay('ADS', '2020-03-10', bar)).toBe(bar);
    expect(correctedDay('NONE', '2020-03-09', bar)).toBe(bar);
  });
});
