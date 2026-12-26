import { describe, expect, it } from 'vitest';
import { indexDaysText, membersReport, rangesOf, stayDays, twiceOn } from './index-days';

const bar = (day: string, c: number, v = 100) => ({ day, o: c, h: c + 1, l: c - 1, c, v });
const map = (...bars: ReturnType<typeof bar>[]) => new Map(bars.map((b) => [b.day, b]));
const [D1, D2, D3, D4] = ['2020-03-31', '2020-04-01', '2020-04-02', '2020-04-03'] as const;

describe('the index lists, day by day (N880)', () => {
  it('names each day that is not the company’s own bar', () => {
    const found = stayDays([D1, D2, D3, D4], map(bar(D1, 16), bar(D2, 7), bar(D4, 9)), [
      map(bar(D1, 16), bar(D2, 13), bar(D3, 13)),
    ]);
    expect(found.map((f) => f.finding)).toEqual([
      'right',
      'other prices',
      'missing',
      'only in the store',
    ]);
    expect(stayDays([D1], map(), [map()])[0]?.finding).toBe('vendor has none');
    expect(stayDays([D1], map(bar(D1, 16, 5)), [map(bar(D1, 16))])[0]?.finding).toBe('volume');
  });

  it('holds a day open on which the stay’s two ends name two companies, whatever is stored', () => {
    const [f] = stayDays([D2], map(bar(D2, 7)), [map(bar(D2, 7)), map(bar(D2, 13))]);
    expect(f?.finding).toBe('two companies');
  });

  it('counts a company twice by its instrument or by its bar, not two share classes', () => {
    const b = bar(D1, 50);
    expect(
      twiceOn([
        { symbol: 'KORS', instrumentId: 1, bar: b },
        { symbol: 'GOOG', instrumentId: 3, bar: bar(D1, 1000) },
        { symbol: 'CPRI', instrumentId: 2, bar: { ...b } },
        { symbol: 'GOOGL', instrumentId: 4, bar: bar(D1, 1001) },
        { symbol: 'KORS2', instrumentId: 1, bar: undefined },
        { symbol: 'NONE', instrumentId: null, bar: undefined },
      ]),
    ).toEqual([
      ['KORS', 'CPRI'],
      ['KORS', 'KORS2'],
    ]);
  });

  it('reports ranges, open ones apart from explained ones', () => {
    const ranges = rangesOf(
      { group: 'sp500', symbol: 'X', heldAs: 'Y' },
      [D1, D2, D3].map((day) => ({ day, finding: 'missing' as const, detail: '' })),
    );
    expect(ranges).toMatchObject([{ from: D1, to: D3, days: 3 }]);
    const text = indexDaysText({
      from: D1,
      to: D4,
      groups: [],
      stays: [],
      right: 1,
      ranges: [ranges[0]!, { ...ranges[0]!, days: 2, why: 'Halted.' }],
    });
    expect(text).toContain('1. Member-days without a bar: 3 open, 2 explained.');
  });

  it('tells the app of a stay once, and raises nothing where Alpaca has no bar or another volume', () => {
    const stay = { symbol: 'X', from: D1, to: D4, instrumentId: 1, heldAs: 'X' };
    const range = { symbol: 'X', heldAs: 'X', detail: '', why: null };
    const r = membersReport({
      from: D1,
      to: D4,
      groups: [],
      stays: [
        { ...stay, group: 'ndx' },
        { ...stay, group: 'sp500' },
      ],
      right: 0,
      ranges: ['ndx', 'sp500'].flatMap((group) => [
        { ...range, group, finding: 'missing' as const, from: D1, to: D1, days: 1 },
        { ...range, group, finding: 'other prices' as const, from: D2, to: D2, days: 1 },
        { ...range, group, finding: 'volume' as const, from: D3, to: D3, days: 1 },
        { ...range, group, finding: 'vendor has none' as const, from: D4, to: D4, days: 1 },
      ]),
    });
    expect(r).toMatchObject({
      stays: 1,
      differing: [{ symbol: 'X', from: D1, to: D4, days: 2 }],
      known: [{ symbol: 'X', days: 1, why: `Alpaca has no bar either from ${D4} to ${D4}` }],
    });
    expect(r.known).toHaveLength(1);
    expect(r.open).toHaveLength(4);
  });
});
