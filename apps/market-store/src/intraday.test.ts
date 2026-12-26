import { describe, expect, it } from 'vitest';
import { compareFiveMinute, emptyStudy, exactFive, gateFive, recommendFive } from './compare-5m';
import {
  aggregateBars,
  canonicalT,
  dayWindow,
  monthsBetween,
  planUnits,
  toIntradayRow,
  type IntradayRow,
} from './intraday';
import { originVendor } from './mirror';
import { isOpeningBar, optionUnderlyings, planOptionUnits } from './options-store';
import { planEstimates, planText } from './plan';

const at = (iso: string) => Date.parse(iso);
const row = (
  iso: string,
  o: number,
  h: number,
  l: number,
  c: number,
  v: number,
  vw?: number,
  n = 1,
): IntradayRow => ({
  ts: at(iso),
  tText: null,
  o: String(o),
  h: String(h),
  l: String(l),
  c: String(c),
  v: String(v),
  n: String(n),
  vw: vw === undefined ? null : String(vw),
});

describe('5-minute bars from 1-minute bars (N818)', () => {
  it('builds clock-aligned buckets: first open, high, low, last close, sums, weighted VWAP', () => {
    const minutes = [
      row('2024-06-10T13:30:00Z', 10, 11, 9.5, 10.5, 100, 10.2, 3),
      row('2024-06-10T13:31:00Z', 10.5, 12, 10.4, 11, 300, 11.4, 5),
      row('2024-06-10T13:34:00Z', 11, 11.2, 9, 9.1, 100, 10, 2),
      row('2024-06-10T13:35:00Z', 9.1, 9.3, 9.0, 9.2, 50, 9.15, 1),
    ];
    const five = aggregateBars(minutes, 5);
    expect(five.map((b) => canonicalT(b.ts))).toEqual([
      '2024-06-10T13:30:00Z',
      '2024-06-10T13:35:00Z',
    ]);
    expect(five[0]).toMatchObject({ o: '10', h: '12', l: '9', c: '9.1', v: '500', n: '10' });
    // (100 × 10.2 + 300 × 11.4 + 100 × 10) / 500
    expect(Number(five[0]!.vw)).toBeCloseTo(10.88, 12);
    expect(five[1]).toMatchObject({ o: '9.1', c: '9.2', v: '50', vw: '9.15' });
  });

  it('builds a bucket from the minutes it has and none for a bucket with no minute', () => {
    const five = aggregateBars(
      [
        row('2024-06-10T13:32:00Z', 1, 1, 1, 1, 1, 1),
        row('2024-06-10T13:47:00Z', 2, 2, 2, 2, 1, 2),
        row('2024-06-10T13:49:00Z', 3, 3, 3, 3, 1, 3),
      ],
      5,
    );
    expect(five.map((b) => canonicalT(b.ts))).toEqual([
      '2024-06-10T13:30:00Z',
      '2024-06-10T13:45:00Z',
    ]);
    expect(five[1]).toMatchObject({ o: '2', c: '3', v: '2', vw: '2.5' });
  });

  it('keeps buckets on the clock on a half day, after the 13:00 close too', () => {
    // 2024-11-29 closed at 13:00 New York (18:00Z); late trades still make bars.
    const five = aggregateBars(
      [
        row('2024-11-29T17:58:00Z', 5, 5, 5, 5, 10, 5),
        row('2024-11-29T17:59:00Z', 6, 6, 6, 6, 10, 6),
        row('2024-11-29T18:00:00Z', 7, 7, 7, 7, 10, 7),
        row('2024-11-29T18:03:00Z', 8, 8, 8, 8, 10, 8),
      ],
      5,
    );
    expect(five.map((b) => [canonicalT(b.ts), b.o, b.c])).toEqual([
      ['2024-11-29T17:55:00Z', '5', '6'],
      ['2024-11-29T18:00:00Z', '7', '8'],
    ]);
  });

  it('leaves VWAP and trade count out when a minute had none', () => {
    const r = row('2024-06-10T13:30:00Z', 1, 1, 1, 1, 10);
    const five = aggregateBars(
      [r, { ...row('2024-06-10T13:31:00Z', 1, 1, 1, 1, 10, 1), n: null }],
      5,
    );
    expect(five[0]).toMatchObject({ vw: null, n: null, v: '20' });
  });

  it('keeps the vendor’s time text only when it is not the canonical form', () => {
    expect(
      toIntradayRow({ t: '2024-06-10T13:30:00Z', o: 1, h: 1, l: 1, c: 1, v: 1, n: 1, vw: 1 }).tText,
    ).toBeNull();
    expect(
      toIntradayRow({
        t: '2024-06-10T13:30:00.000Z',
        o: 1,
        h: 1,
        l: 1,
        c: 1,
        v: 1,
        n: undefined,
        vw: undefined,
      }).tText,
    ).toBe('2024-06-10T13:30:00.000Z');
  });

  it('asks for whole New York days across a daylight-saving change', () => {
    expect(dayWindow('2024-03-08', '2024-03-11')).toEqual({
      start: '2024-03-08T05:00:00.000Z',
      end: '2024-03-12T03:59:59.000Z',
    });
  });
});

describe('the resumable minute backfill (N818)', () => {
  const insts = [
    { instrumentId: 1, symbol: 'AAA' },
    { instrumentId: 2, symbol: 'BBB' },
  ];
  it('plans symbol-months, skipping those done and resuming those partly done', () => {
    expect(monthsBetween('2024-01-15', '2024-03-02')).toEqual(['2024-01', '2024-02', '2024-03']);
    const done = new Map([
      [
        1,
        new Map([
          ['2024-01', '2024-01-31'],
          ['2024-02', '2024-02-10'],
        ]),
      ],
    ]);
    const units = planUnits(insts, done, { from: '2024-01-15', to: '2024-03-02' });
    expect(units.map((u) => [u.month, u.from, u.to, u.instruments.map((i) => i.symbol)])).toEqual([
      ['2024-01', '2024-01-15', '2024-01-31', ['BBB']],
      ['2024-02', '2024-02-11', '2024-02-29', ['AAA']],
      ['2024-02', '2024-02-01', '2024-02-29', ['BBB']],
      ['2024-03', '2024-03-01', '2024-03-02', ['AAA', 'BBB']],
    ]);
    // Everything done: nothing to ask.
    const all = new Map(
      insts.map((i) => [
        i.instrumentId,
        new Map([
          ['2024-01', '2024-01-31'],
          ['2024-02', '2024-02-29'],
          ['2024-03', '2024-03-02'],
        ]),
      ]),
    );
    expect(planUnits(insts, all, { from: '2024-01-15', to: '2024-03-02' })).toEqual([]);
  });

  it('nightly: held instruments from the refetch day or the first day not read, new ones from the start', () => {
    const done = new Map([[1, new Map([['2024-01', '2024-01-20']])]]);
    const units = planUnits(
      insts,
      done,
      { from: '2024-01-02', to: '2024-02-05' },
      {
        refetchFrom: '2024-01-29',
        knownOnlyRecent: true,
      },
    );
    expect(units.map((u) => [u.month, u.from, u.to, u.instruments.map((i) => i.symbol)])).toEqual([
      ['2024-01', '2024-01-21', '2024-01-31', ['AAA']],
      ['2024-01', '2024-01-02', '2024-01-31', ['BBB']],
      ['2024-02', '2024-02-01', '2024-02-05', ['AAA', 'BBB']],
    ]);
  });

  it('nightly: never marks days read that a stopped backfill had not reached (N845)', () => {
    // The backfill was stopped after 2024-01; the nightly update comes before it goes on.
    const night = { refetchFrom: '2024-03-20', knownOnlyRecent: true };
    const range = { from: '2024-01-02', to: '2024-03-27' };
    const one = [insts[0]!];
    const first = planUnits(
      one,
      new Map([[1, new Map([['2024-01', '2024-01-31']])]]),
      range,
      night,
    );
    // The last month whole, not from the refetch day; February is left to the backfill.
    expect(first.map((u) => [u.from, u.to])).toEqual([['2024-03-01', '2024-03-27']]);
    const after = new Map([
      [
        1,
        new Map([
          ['2024-01', '2024-01-31'],
          ['2024-03', '2024-03-27'],
        ]),
      ],
    ]);
    expect(planUnits(one, after, range).map((u) => [u.from, u.to])).toEqual([
      ['2024-02-01', '2024-02-29'],
    ]);
    // A month read only partly before the refetch day is finished; a whole one is not asked again.
    const partly = new Map([
      [
        1,
        new Map([
          ['2024-01', '2024-01-31'],
          ['2024-02', '2024-02-09'],
          ['2024-03', '2024-03-26'],
        ]),
      ],
    ]);
    expect(planUnits(one, partly, range, night).map((u) => [u.from, u.to])).toEqual([
      ['2024-02-10', '2024-02-29'],
      ['2024-03-20', '2024-03-27'],
    ]);
  });

  it('splits a month into requests of at most 100 symbols', () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ instrumentId: i, symbol: `S${i}` }));
    const units = planUnits(many, new Map(), { from: '2024-01-02', to: '2024-01-31' });
    expect(units.map((u) => u.instruments.length)).toEqual([100, 100, 50]);
  });
});

describe('options backfill units (N818)', () => {
  const contracts = [
    { contractId: 1, symbol: 'SPY240315C00500000', underlying: 'SPY', expiry: '2024-03-15' },
    { contractId: 2, symbol: 'SPY240315P00500000', underlying: 'SPY', expiry: '2024-03-15' },
    { contractId: 3, symbol: 'SPY240419C00500000', underlying: 'SPY', expiry: '2024-04-19' },
    { contractId: 4, symbol: 'SPY240119C00500000', underlying: 'SPY', expiry: '2024-01-19' },
    { contractId: 5, symbol: '1SPY240419C00500000', underlying: 'SPY', expiry: '2024-04-19' },
  ];
  it('groups contracts by expiry month from February 2024, skipping done months and odd symbols', () => {
    const units = planOptionUnits(
      contracts,
      new Map([['SPY', new Map([['2024-03', '2024-03-31']])]]),
      '2024-04-10',
    );
    expect(units.map((u) => [u.month, u.from, u.to, u.contracts.map((c) => c.contractId)])).toEqual(
      [['2024-04', '2024-02-01', '2024-04-10', [3]]],
    );
    // N845, at night: an expiry month never read is read whole, never marked read from its last
    // days; one read partly goes on where it stopped; a done one is not asked again.
    const night = (done: [string, string][]) =>
      planOptionUnits(contracts, new Map([['SPY', new Map(done)]]), '2024-04-10', {
        refetchFrom: '2024-04-03',
        knownOnlyRecent: true,
      }).map((u) => [u.month, u.from, u.to]);
    expect(night([['2024-03', '2024-03-31']])).toEqual([['2024-04', '2024-02-01', '2024-04-10']]);
    expect(
      night([
        ['2024-03', '2024-03-08'],
        ['2024-04', '2024-04-09'],
      ]),
    ).toEqual([
      ['2024-03', '2024-03-09', '2024-03-31'],
      ['2024-04', '2024-04-03', '2024-04-10'],
    ]);
  });

  it('lists the seed underlyings and every S&P 500 member since February 2024', () => {
    const u = optionUnderlyings(
      [
        { symbol: 'OLD', toDate: '2023-12-29' },
        { symbol: 'LEFT', toDate: '2024-06-21' },
        { symbol: 'NOW', toDate: null },
      ],
      ['AAPL'],
    );
    expect(u).toContain('SPY');
    expect(u).toContain('LEFT');
    expect(u).toContain('NOW');
    expect(u).not.toContain('OLD');
  });

  it('keeps only the session-opening 30-minute bar', () => {
    expect(isOpeningBar('2024-06-10T13:30:00Z')).toBe(true);
    expect(isOpeningBar('2024-06-10T14:00:00Z')).toBe(false);
    expect(isOpeningBar('2024-12-02T14:30:00Z')).toBe(true);
  });
});

describe('compare-5m and the plan (N818)', () => {
  it('recommends the built bars only when every field matches; reports T1 beside it (N884)', () => {
    const built = aggregateBars([row('2024-06-10T13:30:00Z', 1, 2, 1, 2, 10, 1.5, 2)], 5);
    const same = compareFiveMinute(
      'X',
      [{ t: '2024-06-10T13:30:00Z', o: 1, h: 2, l: 1, c: 2, v: 10, n: 2, vw: 1.5 }],
      built,
      emptyStudy(),
    );
    expect(recommendFive(same)).toBe('aggregate');
    const off = compareFiveMinute(
      'X',
      [{ t: '2024-06-10T13:30:00Z', o: 1, h: 2, l: 1, c: 2, v: 10, n: 2, vw: 1.500001 }],
      built,
      emptyStudy(),
    );
    expect(off.differing.vw).toBe(1);
    // A choice of source stays exact; the VWAP is within T1 all the same.
    expect(recommendFive(off)).toBe('stored');
    expect(gateFive(off).passed).toBe(true);
    expect(exactFive(off)).toBe(false);
    expect(exactFive(same)).toBe(true);
    const near = compareFiveMinute(
      'X',
      [{ t: '2024-06-10T13:30:00Z', o: 1, h: 2, l: 1, c: 2.01, v: 10, n: 2, vw: 1.5 }],
      built,
      emptyStudy(),
    );
    expect(gateFive(near).passed).toBe(true); // one cent: within T1
    const far = compareFiveMinute(
      'X',
      [{ t: '2024-06-10T13:30:00Z', o: 1, h: 2, l: 1, c: 2.02, v: 10, n: 2, vw: 1.5 }],
      built,
      emptyStudy(),
    );
    // Beyond T1 on one bar of one bar compared: under 99.99% the same.
    expect(gateFive(far).passed).toBe(false);
  });

  it('estimates scope (b) without a request', () => {
    const lines = planEstimates({
      instruments: 1300,
      minuteFrom: '2020-01-02',
      to: '2026-12-23',
      minuteUnitsDone: 0,
      underlyings: 515,
      contracts: null,
      optionUnitsDone: 0,
      optionUnitsTotal: null,
      cap: 1000,
      concurrency: 4,
    });
    const minute = lines[0]!;
    expect(minute.requests).toBeGreaterThan(100_000);
    expect(minute.requests).toBeLessThan(200_000);
    expect(minute.minutesAtCap).toBeCloseTo(minute.requests / 1000, 6);
    expect(planText(lines, 1000, 4).length).toBe(lines.length + 2);
  });

  it('names the vendor behind a recorded chain', () => {
    expect(originVendor('opra')).toBe('alpaca');
    expect(originVendor('alpaca_indicative')).toBe('alpaca');
    expect(originVendor('cboe')).toBe('cboe');
  });
});
