import { describe, expect, it } from 'vitest';
import { isTradingDay } from './calendar';
import { STRAY_PRINTS, strayPrintsOf, withoutStray } from './stray-prints';

const cents = (x: number) => Math.round(x * 100) / 100;

describe('daily highs and lows no trade of the day made (N912)', () => {
  it('lists each side of a trading day once, from 5% on, by symbol and day', () => {
    const keys = STRAY_PRINTS.map(([s, d, side]) => `${s} ${d} ${side}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual([...keys].sort());
    for (const [symbol, day, , off] of STRAY_PRINTS) {
      expect(off, symbol).toBeGreaterThan(1.05);
      expect(isTradingDay(day), `${symbol} ${day}`).toBe(true);
    }
  });

  it('brings NVIDIA’s high of its split day back to the minutes’ own', () => {
    const [stray] = strayPrintsOf('NVDA')?.get('2024-06-10') ?? [];
    expect(stray?.[2]).toBe('high');
    const bar = { o: 120.37, h: 195.95, l: 117.01, c: 121.79 };
    expect(withoutStray(bar, 'high', stray?.[3] as number, cents)).toBe(123.1);
    expect(strayPrintsOf('SPY')).toBeUndefined();
  });

  it('keeps the open and close inside the range, and leaves a bar the feed has corrected', () => {
    // An auction print a little above every minute: the high is the open.
    expect(withoutStray({ o: 100.5, h: 110, l: 99, c: 100 }, 'high', 1.1, cents)).toBe(100.5);
    expect(withoutStray({ o: 100.5, h: 101, l: 90, c: 100 }, 'low', 1.112, cents)).toBe(100);
    // The feed's own correction came in: taking it off again would cut into the day's prices.
    expect(withoutStray({ o: 120.37, h: 123.1, l: 117.01, c: 121.79 }, 'high', 1.59, cents)).toBe(
      123.1,
    );
    expect(withoutStray({ o: 100.5, h: 101, l: 99, c: 100 }, 'low', 1.112, cents)).toBe(99);
  });
});
