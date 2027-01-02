import { createDefinition, sequentialIds } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import type { Bar, EventData } from '@tm/domain';
import type { LoadedData } from './data';
import { sealedYearsProblem, sealLoadedData } from './sealed';
import { runWorkPackage, WORK_PACKAGE_VERSION, type BacktestWorkPackage } from './work-package';
import { DEFAULT_BACKTEST_INPUTS } from './inputs';

/** N1000 (ADR 0261): the T01–T05 family never reads its sealed days, warm-up included. */

const seal = { family: 'T01–T05 hourly pullback', sealedFrom: '2025-01-01' };
const sealed = { research: seal };

describe('sealed research years', () => {
  it('lets a strategy without a seal read any days', () => {
    expect(sealedYearsProblem({}, { from: '2025-03-01', to: '2026-06-30' })).toBeUndefined();
    expect(sealedYearsProblem(undefined, { from: '2025-03-01', to: '2026-06-30' })).toBeUndefined();
  });
  it('allows 2016–2024 and refuses a run that ends in the sealed days', () => {
    expect(sealedYearsProblem(sealed, { from: '2016-01-04', to: '2024-12-31' })).toBeUndefined();
    expect(sealedYearsProblem(sealed, { from: '2024-06-01', to: '2025-01-01' })).toMatch(
      /T01–T05 hourly pullback research, whose days from 2025-01-01 are sealed/,
    );
    expect(sealedYearsProblem(sealed, { from: '2025-02-01', to: '2025-06-30' })).toMatch(
      /End the test before 2025-01-01/,
    );
  });
  it('checks every series the run would load, not only its dates', () => {
    const dates = { from: '2024-01-02', to: '2024-12-31' };
    // A derived range (say, a benchmark or a look-ahead series) reaching past the seal.
    const plans = [
      { from: '2023-11-01', to: '2024-12-31' },
      { from: '2024-01-02', to: '2025-01-31' },
    ];
    expect(sealedYearsProblem(sealed, dates, plans)).toBeDefined();
    expect(sealedYearsProblem(sealed, dates, [plans[0]!])).toBeUndefined();
  });
  it('stops a work package before a single bar is loaded', async () => {
    const def = { ...createDefinition(sequentialIds('s')), research: seal };
    let asked = 0;
    const pkg: BacktestWorkPackage = {
      version: WORK_PACKAGE_VERSION,
      runId: 'r',
      inputs: { ...DEFAULT_BACKTEST_INPUTS, from: '2024-06-03', to: '2025-03-31' },
      definition: def,
      instruments: new Map(),
      members: [],
      plans: [],
      universeWarnings: [],
      readWarnings: [],
    };
    await expect(
      runWorkPackage(pkg, {
        bars: {
          getBars: async () => {
            asked++;
            throw new Error('read');
          },
        },
      }),
    ).rejects.toThrow(/sealed/);
    expect(asked).toBe(0);
  });

  describe('after loading', () => {
    const bar = (start: string, end = start) => ({ start, end }) as unknown as Bar;
    const loaded = (): LoadedData => ({
      series: new Map([
        ['spy|1h|split_and_dividend|regular', [bar('2024-12-31T20:00:00Z')]],
        ['xlk|1d|split_and_dividend|regular', [bar('2024-12-31T05:00:00Z')]],
      ]),
      dataVersions: [],
      warnings: [],
      fundamentals: new Map([
        [
          'a',
          [
            { availableFrom: '2024-11-01T20:00:00Z' },
            { availableFrom: '2025-02-01T20:00:00Z' },
          ] as never,
        ],
      ]),
      options: new Map([['a', [{ asOfDate: '2024-12-31' }, { asOfDate: '2025-01-01' }] as never]]),
      events: {
        earnings: new Map([['a', [{ announcedAt: '2025-01-28T21:00:00Z' }] as never]]),
        calendar: new Map([['a', [{ date: '2024-10-30' }, { date: '2025-01-28' }] as never]]),
        deals: new Map([
          [
            'a',
            [
              {
                announcedAt: '2024-06-01T12:00:00Z',
                changes: [
                  { date: '2024-06-01', status: 'announced' },
                  { date: '2025-03-01', status: 'closed' },
                ],
              },
            ] as never,
          ],
        ]),
        rates: [{ date: '2024-12-31' }, { date: '2025-01-01' }] as never,
      } as EventData,
      ml: new Map([
        [
          'm',
          new Map([
            [
              'a',
              [
                { asOf: '2024-12-30', trainingEnd: '2024-06-30' },
                { asOf: '2024-12-31', trainingEnd: '2025-06-30' },
              ] as never,
            ],
          ]),
        ],
      ]),
    });
    it("leaves an unsealed strategy's data untouched", () => {
      const data = loaded();
      const before = JSON.stringify([...data.options!]);
      sealLoadedData({}, data);
      expect(JSON.stringify([...data.options!])).toBe(before);
      expect(data.warnings).toEqual([]);
    });
    it('keeps the bars, drops records dated in the seal and says how many', () => {
      const data = loaded();
      sealLoadedData(sealed, data);
      expect(data.series.get('spy|1h|split_and_dividend|regular')).toHaveLength(1);
      expect(data.fundamentals!.get('a')).toHaveLength(1);
      expect(data.options!.get('a')).toEqual([{ asOfDate: '2024-12-31' }]);
      expect(data.events!.earnings.get('a')).toEqual([]);
      expect(data.events!.calendar.get('a')).toEqual([{ date: '2024-10-30' }]);
      expect(data.events!.deals.get('a')![0]!.changes).toHaveLength(1);
      expect(data.events!.rates).toHaveLength(1);
      // A score made on 2024-12-31 by a model trained into 2025 is sealed too.
      expect(data.ml!.get('m')!.get('a')).toHaveLength(1);
      expect(data.warnings).toEqual([
        "7 filing, event, rate or model records dated from 2025-01-01 were left out: the T01–T05 hourly pullback research's days from then are sealed.",
      ]);
    });
    it('stops when any series, a benchmark or sector ETF included, holds a sealed bar', () => {
      const data = loaded();
      data.series
        .get('xlk|1d|split_and_dividend|regular')!
        .push(bar('2025-01-02T14:30:00Z', '2025-01-02T21:00:00Z'));
      expect(() => sealLoadedData(sealed, data)).toThrow(
        /series xlk\|1d\|split_and_dividend\|regular holds a bar running to 2025-01-02/,
      );
    });
    it('stops on a weekly or other joined bar that starts before the seal but runs into it', () => {
      const data = loaded();
      // The week of Mon 30 Dec 2024 ends with Friday 3 Jan 2025's close.
      data.series.set('spy|1w|split_and_dividend|regular', [
        bar('2024-12-23T14:30:00Z', '2024-12-27T21:00:00Z'),
        bar('2024-12-30T14:30:00Z', '2025-01-03T21:00:00Z'),
      ]);
      expect(() => sealLoadedData(sealed, data)).toThrow(/holds a bar running to 2025-01-03/);
    });
    it('keeps bars that end on the last day before the seal, the 31 December close included', () => {
      const data = loaded();
      data.series.set('spy|1h|split_and_dividend|regular', [
        bar('2024-12-31T20:00:00Z', '2024-12-31T21:00:00Z'),
      ]);
      data.series.set('spy|1w|split_and_dividend|regular', [
        bar('2024-12-23T14:30:00Z', '2024-12-27T21:00:00Z'),
      ]);
      expect(() => sealLoadedData(sealed, data)).not.toThrow();
    });
  });
});
