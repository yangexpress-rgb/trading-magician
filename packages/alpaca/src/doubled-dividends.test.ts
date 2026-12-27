import { isTradingDay } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { DOUBLED_DIVIDENDS, doubledDividendsOf, undoubled } from './doubled-dividends';

describe('dividends the feed takes off twice (N916)', () => {
  it('lists each ex-date of a stock once, in order, with a payment that is a part of the price', () => {
    const keys = DOUBLED_DIVIDENDS.map(([s, day]) => `${s} ${day}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual([...keys].sort());
    for (const [symbol, day, part] of DOUBLED_DIVIDENDS) {
      expect(isTradingDay(day), `${symbol} ${day}`).toBe(true);
      expect(part, symbol).toBeGreaterThan(0);
      expect(part, symbol).toBeLessThan(0.3);
    }
  });

  it('counts Transdigm’s payment once and leaves Ford’s two', () => {
    const part = doubledDividendsOf('TDG')?.find(([, day]) => day === '2025-09-02')?.[2] ?? 0;
    expect(part).toBeCloseTo(0.0643, 4);
    const twice = (1 - part) ** 2;
    expect(twice * undoubled(twice, part)).toBeCloseTo(1 - part, 10);
    expect((1 - part) ** 3 * undoubled((1 - part) ** 3, part)).toBeCloseTo(1 - part, 10);
    expect(doubledDividendsOf('F')).toBeUndefined();
  });

  it('leaves prices that take the payment off once, or not at all', () => {
    expect(undoubled(1 - 0.06, 0.06)).toBe(1);
    expect(undoubled(1, 0.06)).toBe(1);
  });
});
