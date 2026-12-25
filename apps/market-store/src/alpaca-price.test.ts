import { describe, expect, it } from 'vitest';
import { adjustBars, alpacaPrice, type StoredBar } from './adjust';
import { studyRounding } from './compare';
import { FactorDecimal, type EventFactors } from './factors';

const event = (exDate: string, splitRatio: string, dividendFactor = '1'): EventFactors => ({
  exDate,
  splitRatio,
  dividendFactor,
  spinoffFactor: '1',
  status: 'ok',
});
const stored = (day: string, o: string, h: string, l: string, c: string, vw = c): StoredBar => ({
  day,
  t: `${day}T14:30:00Z`,
  o,
  h,
  l,
  c,
  v: '100',
  n: '5',
  vw,
});
const served = { priceDecimals: null, roundVolume: true, asAlpaca: true };

describe('adjusted prices as Alpaca rounds them (N843)', () => {
  // Alpaca's own daily bars, read 2026-12-25. Each is an exact half unit of the last decimal, where
  // rounding half up gives one more; the price before the split is that half × the split.
  it.each([
    ['SNDK 8:1', '0.125', 612.92, 76.61],
    ['SNDK 8:1', '0.125', 595.56, 74.44],
    ['SNDK 8:1', '0.125', 1070.6, 133.82],
    ['SNDK 8:1', '0.125', 2134.2, 266.77],
    ['SNDK 8:1', '0.125', 1244.6, 155.57],
    ['NFLX 10:1', '0.1', 1208.55, 120.85],
    ['NFLX 10:1', '0.1', 1293.25, 129.32],
    ['NFLX 10:1', '0.1', 1168.55, 116.85],
    ['NFLX 10:1', '0.1', 1184.85, 118.48],
    ['NFLX 10:1', '0.1', 1108.55, 110.85],
    ['SNDK 8:1 under $10', '0.125', 32.3, 4.037],
    ['SNDK 8:1 under $10', '0.125', 32.66, 4.082],
    ['SNDK 8:1 under $10', '0.125', 32.26, 4.032],
  ])('%s (%s): %d is %d', (_, ratio, raw, alpaca) => {
    const split = new FactorDecimal(ratio);
    expect(alpacaPrice(raw, split, split)).toBe(alpaca);
    expect(new FactorDecimal(raw).times(split).toNumber()).toBeGreaterThan(alpaca);
  });

  it('gives three decimals under $10 and four under $1', () => {
    const eighth = new FactorDecimal('0.125');
    const quarter = new FactorDecimal('0.25');
    expect(alpacaPrice(48.49, eighth, eighth)).toBe(6.061); // SNDK's open on 2025-03-03
    expect(alpacaPrice(3.85, quarter, quarter)).toBe(0.9625); // GME's high on 2020-03-02
    expect(alpacaPrice(3.39, quarter, quarter)).toBe(0.8475);
  });

  it('gives every cent of a 2:1, 3:2, 4:1, 10:1 and 1:8 split within half a unit', () => {
    for (const ratio of ['0.5', '0.66666666666666666667', '0.25', '0.1', '8']) {
      const split = new FactorDecimal(ratio);
      for (let cents = 100; cents < 60_000; cents += 7) {
        const got = alpacaPrice(cents / 100, split, split);
        const exact = (cents / 100) * Number(ratio);
        const half = exact >= 10 ? 0.005 : exact >= 1 ? 0.0005 : 0.00005;
        expect(Math.abs(got - exact)).toBeLessThanOrEqual(half + 1e-9);
      }
    }
  });

  it('rounds a dividend’s factor to the cent and leaves later bars their own decimals', () => {
    // SPY, 2026-06-24 13:20 New York, and what Alpaca answered (N836).
    const bars = [
      stored('2026-06-24', '733.81', '733.82', '733.04', '733.13'),
      stored('2026-12-22', '728.5101', '730.675', '728.485', '730.675', '729.123456'),
    ];
    const events = [event('2026-12-18', '1', '0.99428215')];
    const [before, after] = adjustBars(bars, events, 'all', '2026-12-24', served);
    expect(before).toMatchObject({ o: 729.61, h: 729.62, l: 728.85, c: 728.94 });
    expect(after).toMatchObject({ o: 728.5101, h: 730.675, l: 728.485, vw: 729.123456 });
  });

  it('is counted by `compare` beside the plain roundings, which it never recommends', () => {
    const vendorBars = [
      {
        t: '2025-07-08T14:30:00Z',
        c: 120.85,
        h: 129.32,
        l: 116.85,
        n: 5,
        o: 118.48,
        v: 1000,
        vw: 120.85,
      },
    ];
    const s = studyRounding(
      'NFLX',
      'split',
      vendorBars,
      [stored('2025-07-08', '1184.85', '1293.25', '1168.55', '1208.55')],
      [event('2025-11-17', '0.1')],
      '2026-12-25',
    );
    expect(s.asAlpaca).toEqual({ exact: 1, samples: [] });
    expect(s.exact['2 decimals half-up, whole volume']).toBe(0);
    expect(s.best).toBeNull();
  });
});
