import { describe, expect, it } from 'vitest';
import { addDays, isTradingDay, tradingDays } from './calendar';
import { PRICE_SOURCES } from './price-sources';

const sessionBefore = (day: string) => tradingDays(addDays(day, -10), addDays(day, -1)).at(-1);

describe('the companies put together by hand (N880, N905, N910)', () => {
  it('names each once, its parts in order, each read as of the last day before the next', () => {
    expect(new Set(PRICE_SOURCES.map((s) => s.symbol)).size).toBe(PRICE_SOURCES.length);
    for (const s of PRICE_SOURCES) {
      const at = s.symbol;
      const joins = s.segments.flatMap((x) => (x.until ? [x.until] : []));
      expect([...joins].sort(), at).toEqual(joins);
      expect(joins, at).toHaveLength(s.segments.length - 1);
      for (const x of s.segments.slice(0, -1)) {
        expect(isTradingDay(x.until as string), `${at} ${x.until}`).toBe(true);
        // Fortune Brands' last dividend is only on its new ticker, the one of the join day itself.
        const read = at === 'FBIN' ? x.until : sessionBefore(x.until as string);
        expect(x.asOf, `${at} ${x.until}`).toBe(read);
      }
      for (const x of s.segments) {
        if (x.part !== undefined) expect(x.part > 0 && x.part < 1, at).toBe(true);
        expect(x.part !== undefined && x.worth !== undefined, at).toBe(false);
      }
      if (s.first) expect(isTradingDay(s.first), at).toBe(true);
    }
  });
});
