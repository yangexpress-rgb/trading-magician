import { describe, expect, it } from 'vitest';
import { adjustBars, alpacaPrice, minuteShares, type StoredBar } from './adjust';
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

  // The wide check of 2026-12-25: exact half cents after two or more reverse splits (N859).
  it.each([
    ['SQQQ, 1:5 twice', ['5', '5'], '34.375', 859.37],
    ['SQQQ, 1:5 twice', ['5', '5'], '6.915', 172.87],
    ['SQQQ, 1:5 four times', ['5', '5', '5', '5'], '40.235', 25146.87],
    ['SDS, 1:5 twice', ['5', '5'], '48.475', 1211.87],
    ['GP, 1:5 and 1:10', ['5', '10'], '14.6999', 734.99],
  ])('%s: the ratios are multiplied before the price is divided', (_, ratios, raw, alpaca) => {
    const events = ratios.map((r, k) => event(`2026-0${k + 1}-05`, r));
    const [bar] = adjustBars(
      [stored('2025-06-02', raw, raw, raw, raw)],
      events,
      'split',
      '2026-12-25',
      served,
    );
    expect(bar).toMatchObject({ o: alpaca, h: alpaca, l: alpaca, c: alpaca });
  });

  it('rounds a bar whose later splits cancel each other out', () => {
    // SVXY on 2016-01-04: 2:1, 1:4 and 2:1 follow it, and Alpaca serves 47.26 for 47.264.
    const events = [
      event('2017-07-17', '0.5'),
      event('2018-09-18', '4'),
      event('2024-04-11', '0.5'),
    ];
    const bars = [
      stored('2016-01-04', '47.264', '47.264', '47.264', '47.264'),
      stored('2025-01-03', '47.264', '47.264', '47.264', '47.264'),
    ];
    const got = adjustBars(bars, events, 'split', '2026-12-25', served);
    expect(got.map((b) => b.c)).toEqual([47.26, 47.264]);
  });

  it('keeps the decimals of a former company’s bars that Alpaca left out of a later split (N870)', () => {
    // STR: Questar until 2016, another company since 2022-06-06, whose 1-for-4 reverse split is not
    // in Questar's bars. The move read from the bars undoes it. Alpaca's lows, read 2026-12-25.
    const events: EventFactors[] = [
      { ...event('2022-06-06', '0.25'), status: 'vendor_adjusted' },
      event('2022-06-07', '4'),
    ];
    const lows = ['18.6516', '18.375', '24.8201', '24.805', '25.115'];
    const bars = lows.map((l, k) => stored(`2016-02-0${k + 1}`, l, l, l, l));
    const got = adjustBars(bars, events, 'split', '2026-12-25', served);
    expect(got.map((b) => b.l)).toEqual(lows.map(Number));
    // Both can stand on one day, in either order.
    const sameDay = events.map((e) => ({ ...e, exDate: '2022-06-06' }));
    for (const list of [sameDay, [...sameDay].reverse()])
      expect(adjustBars(bars, list, 'split', '2026-12-25', served)).toEqual(got);
    // The later company's own bars before its split are adjusted and rounded as ever.
    const [own] = adjustBars(
      [stored('2022-06-06', '6.805', '6.805', '6.805', '6.805')],
      events,
      'split',
      '2026-12-25',
      served,
    );
    expect(own?.c).toBe(27.22);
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

  // The wide check of 2026-12-25: exact halves after a dividend (N865).
  it.each([
    ['AKR', '0.98958333333333333', 19.68, 19.47],
    ['FBRT', '0.94642857142857143', 9.1, 8.612],
    ['MIDD', '0.80440848214285714', 89.6, 72.07],
  ])('%s: a dividend is divided out as a split is', (_, factor, raw, alpaca) => {
    expect(alpacaPrice(raw, new FactorDecimal(1), new FactorDecimal(factor))).toBe(alpaca);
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

describe('adjusted volume as Alpaca cuts it (N852)', () => {
  const shares = (v: string, ratio: string) => {
    const bar = { ...stored('2023-01-03', '50', '51', '49', '50'), v };
    return adjustBars([bar], [event('2023-08-17', ratio)], 'split', '2026-12-24', served)[0]!.v;
  };

  it('drops the part of a share a split leaves', () => {
    const threeForTwo = new FactorDecimal(2).div(3).toString();
    expect(shares('101', threeForTwo)).toBe(151); // 151.5
    expect(shares('100', threeForTwo)).toBe(150);
    expect(shares('104', '5')).toBe(20); // 20.8, a 1-for-5 reverse split
    expect(shares('3', new FactorDecimal(1).div(3).toString())).toBe(9);
    expect(shares('41238580', '0.1')).toBe(412385800);
  });

  it('drops it in every minute of a longer bar', () => {
    const at = Date.parse('2026-01-12T14:30:00Z');
    const minutes = [104, 103, 100, 109].map((v, i) => ({ ts: at + i * 60_000, v: String(v) }));
    const later = { ts: at + 300_000, v: '7' };
    const size = 300_000;
    const five = new FactorDecimal(5);
    expect([...minuteShares([...minutes, later], size, () => five)]).toEqual([
      [at, 20 + 20 + 20 + 21],
      [at + size, 1],
    ]);
    // One share that became ten leaves no part of a share: the bars' own volume stands.
    expect(minuteShares(minutes, size, () => new FactorDecimal('0.1')).size).toBe(0);
    expect(minuteShares(minutes, size, () => new FactorDecimal(1)).size).toBe(0);
  });
});
