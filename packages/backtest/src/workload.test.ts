import { describe, expect, it } from 'vitest';
import type { SeriesPlan } from './data';
import { CONTEXT_INSTRUMENT_ID, createDefinition, type StrategyDefinition } from '@tm/domain';
import {
  estimateWorkload,
  countsTowardHourlyLimit,
  isDailyWorkload,
  isHourlyWorkload,
  MAX_BACKTEST_BARS,
  STUDIO_DAILY_MAX_BARS,
  STUDIO_HOURLY_MAX_BARS,
  studioMaxBars,
  paperBarsKept,
  paperWorkloadProblem,
  workloadProblem,
} from './workload';

const plan = (instrumentId: string, interval: string, from: string, to: string): SeriesPlan =>
  ({
    spec: { instrumentId, interval, adjustment: 'split_and_dividend', session: 'regular' },
    from,
    to,
  }) as SeriesPlan;

/** The failed Earnings breakout runs: a daily run with a 5-minute Last/Low for every member. */
const earningsBreakout = (members: number, from: string) =>
  Array.from({ length: members }, (_, i) => [
    plan(`m${i}`, '1d', '2025-06-01', '2026-11-07'),
    plan(`m${i}`, '5m', from, '2026-11-07'),
  ]).flat();

describe('back test workload (ADR 0081)', () => {
  it('estimates bars per interval from trading days in each series range', () => {
    const w = estimateWorkload(earningsBreakout(2, '2025-11-08'));
    expect(w.series).toBe(4);
    expect(w.byInterval['5m']).toMatchObject({ series: 2, instruments: 2, from: '2025-11-08' });
    // 365 days ≈ 252 trading days × 78 five-minute bars, per member.
    expect(w.byInterval['5m']?.estimatedBars).toBe(2 * 252 * 78);
  });

  it('refuses the S&P 500 with a year of 5-minute bars, saying what drives the size', () => {
    expect(workloadProblem(earningsBreakout(502, '2025-11-08'))).toMatch(
      /^This back test needs about 10\.\d\d million price bars, mostly 5-minute bars for 502 instruments over about 12 months\. A back test can hold up to 1\.20 million\. Shorten the dates or test fewer stocks\.$/,
    );
  });

  it('lets through smaller versions of the same strategy', () => {
    expect(workloadProblem(earningsBreakout(25, '2025-11-08'))).toBeUndefined();
    expect(workloadProblem(earningsBreakout(502, '2026-10-08'))).toBeUndefined();
    const daily = Array.from({ length: 502 }, (_, i) =>
      plan(`m${i}`, '1d', '2024-11-01', '2026-11-07'),
    );
    expect(workloadProblem(daily)).toBeUndefined();
  });

  it('uses the limit it is given', () => {
    const plans = earningsBreakout(1, '2025-11-08');
    expect(estimateWorkload(plans).estimatedBars).toBeLessThan(MAX_BACKTEST_BARS);
    expect(workloadProblem(plans, 1_000)).toMatch(/for 1 instrument over/);
  });
});

describe('paper run workload (ADR 0087)', () => {
  const sp500 = (offset: number, adjustments: ('split_and_dividend' | 'none')[]) => {
    const def = createDefinition();
    def.trade = {
      kind: 'group',
      universe: { type: 'builtin', id: 'sp500' },
    } as StrategyDefinition['trade'];
    def.entry.condition = {
      kind: 'group',
      id: 'g',
      op: 'and',
      negate: false,
      children: adjustments.map((adjustment, i) => ({
        kind: 'comparison' as const,
        id: `c${i}`,
        operator: 'gt' as const,
        left: {
          kind: 'market' as const,
          id: `m${i}`,
          instrumentId: CONTEXT_INSTRUMENT_ID,
          field: 'low' as const,
          interval: '5m' as const,
          adjustment,
          session: 'regular' as const,
          offset,
        },
        right: { kind: 'constant' as const, id: `k${i}`, value: '1' },
      })),
    };
    return def;
  };

  it('keeps what the rules read plus two sessions, not the load margin', () => {
    const spec = {
      instrumentId: 'a',
      interval: '5m',
      adjustment: 'none',
      session: 'regular',
    } as const;
    expect(paperBarsKept({ spec, bars: 2 })).toBe(158);
    expect(paperBarsKept({ spec, bars: 500 })).toBe(656);
    // Daily: what the rules read plus five, e.g. a 12-month return ranking.
    expect(paperBarsKept({ spec: { ...spec, interval: '1d' }, bars: 254 })).toBe(259);
  });

  it('lets the S&P 500 run on 5-minute rules, even reading two price bases', () => {
    expect(
      paperWorkloadProblem(sp500(0, ['split_and_dividend', 'none']), 503, '2026-11-12'),
    ).toBeUndefined();
  });

  it('refuses rules that read hundreds of 5-minute bars back over the S&P 500', () => {
    expect(
      paperWorkloadProblem(sp500(500, ['split_and_dividend', 'none']), 503, '2026-11-12'),
    ).toMatch(/mostly 5-minute bars for 503 stocks\. A paper run can keep up to 400,000/);
  });
});

describe("the Mac Studio's hourly limit (N1003)", () => {
  /** S&P 500 hourly over `from`-2024-12-31, with a daily series each, SPY and 11 sector ETFs. */
  const sp500Hourly = (from: string, warmFrom = from) => [
    ...Array.from({ length: 500 }, (_, i) => [
      plan(`m${i}`, '1h', warmFrom, '2024-12-31'),
      plan(`m${i}`, '1d', '2023-01-03', '2024-12-31'),
    ]).flat(),
    plan('spy', '1h', warmFrom, '2024-12-31'),
    ...Array.from({ length: 11 }, (_, i) => plan(`xl${i}`, '1h', warmFrom, '2024-12-31')),
  ];

  it('gives an hourly workload 2.3 million bars on the Studio, others the usual limit', () => {
    expect(STUDIO_HOURLY_MAX_BARS).toBe(2_300_000);
    expect(isHourlyWorkload(sp500Hourly('2024-01-02'))).toBe(true);
    expect(studioMaxBars(sp500Hourly('2024-01-02'))).toBe(STUDIO_HOURLY_MAX_BARS);
    const fiveMinute = [
      plan('a', '5m', '2024-01-02', '2024-12-31'),
      plan('a', '1h', '2024-01-02', '2024-12-31'),
    ];
    expect(isHourlyWorkload(fiveMinute)).toBe(false);
    expect(studioMaxBars(fiveMinute)).toBe(MAX_BACKTEST_BARS);
    expect(studioMaxBars([plan('a', '1d', '2016-01-04', '2024-12-31')])).toBe(
      STUDIO_DAILY_MAX_BARS,
    );
  });

  it('gives a daily workload 1.7 million bars on the Studio: S00402 over 2016-2026 fits (N1004)', () => {
    expect(STUDIO_DAILY_MAX_BARS).toBe(1_700_000);
    // About 530 point-in-time members with a year of warm-up, plus SPY: about 1.5M estimated.
    const tenYears = [
      ...Array.from({ length: 530 }, (_, i) => plan(`m${i}`, '1d', '2015-01-02', '2026-12-23')),
      plan('spy', '1d', '2015-01-02', '2026-12-23'),
    ];
    expect(isDailyWorkload(tenYears)).toBe(true);
    expect(workloadProblem(tenYears)).toMatch(/can hold up to 1.20 million/);
    expect(workloadProblem(tenYears, studioMaxBars(tenYears))).toBeUndefined();
    // About 2.3M daily bars, measured to pass the 8 GB child heap, is refused on the Studio too.
    const larger = Array.from({ length: 800 }, (_, i) =>
      plan(`m${i}`, '1d', '2015-01-02', '2026-12-23'),
    );
    expect(workloadProblem(larger, studioMaxBars(larger))).toMatch(/can hold up to 1.70 million/);
    // Daily runs never count toward the two hourly runs at once.
    expect(countsTowardHourlyLimit(tenYears)).toBe(false);
    expect(isDailyWorkload([...tenYears, plan('spy', '5m', '2026-12-01', '2026-12-23')])).toBe(
      false,
    );
  });

  it('counts warm-up, benchmark and sector ETF series toward it', () => {
    // A year of hourly S&P 500 fits; the same year read with a year of hourly warm-up does not
    // fit Railway, and two years with warm-up and the benchmarks pass the Studio's limit too.
    expect(
      workloadProblem(sp500Hourly('2024-01-02'), studioMaxBars(sp500Hourly('2024-01-02'))),
    ).toBeUndefined();
    const withWarmup = sp500Hourly('2024-01-02', '2023-01-03');
    expect(workloadProblem(withWarmup)).toMatch(/can hold up to 1.20 million/);
    expect(workloadProblem(withWarmup, studioMaxBars(withWarmup))).toBeUndefined();
    const long = sp500Hourly('2023-01-03', '2022-06-01');
    expect(estimateWorkload(long).byInterval['1h']!.instruments).toBe(512);
    expect(workloadProblem(long, studioMaxBars(long))).toMatch(/can hold up to 2.30 million/);
  });

  it('counts mixed hourly workloads and sealed research runs toward the two, at the usual bar limit', () => {
    const mixed = [
      plan('a', '1h', '2024-01-02', '2024-12-31'),
      plan('a', '5m', '2024-01-02', '2024-12-31'),
    ];
    expect(countsTowardHourlyLimit(mixed)).toBe(true);
    expect(studioMaxBars(mixed)).toBe(MAX_BACKTEST_BARS);
    const thirtyMinute = [plan('a', '30m', '2024-01-02', '2024-12-31')];
    const sealed = { research: { family: 'T01', sealedFrom: '2025-01-01' } };
    expect(countsTowardHourlyLimit(thirtyMinute)).toBe(false);
    expect(countsTowardHourlyLimit(thirtyMinute, sealed)).toBe(true);
    expect(countsTowardHourlyLimit([plan('a', '1d', '2016-01-04', '2024-12-31')], sealed)).toBe(
      true,
    );
    expect(countsTowardHourlyLimit([plan('a', '1d', '2016-01-04', '2024-12-31')], {})).toBe(false);
    expect(studioMaxBars(thirtyMinute)).toBe(MAX_BACKTEST_BARS);
  });

  it('counts every hourly run toward the two side by side, whatever its size', () => {
    expect(isHourlyWorkload(sp500Hourly('2024-01-02'))).toBe(true);
    expect(isHourlyWorkload([plan('a', '1h', '2024-01-02', '2024-12-31')])).toBe(true);
    expect(
      isHourlyWorkload(
        Array.from({ length: 50 }, (_, i) => plan(`m${i}`, '5m', '2024-01-02', '2024-01-31')),
      ),
    ).toBe(false);
  });
});
