import {
  regularSession,
  type Bar,
  createDefinition,
  holdingCondition,
  nyDate,
  parseDefinition,
  sequentialIds,
  type StrategyDefinition,
} from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
import { SPY, ACCOUNT } from './fixtures/spy-strategies';
import Decimal from 'decimal.js';
import { seriesKey } from './data';
import { dailyBars, inputs, loaded, type Row } from './test-utils';
import type { InstrumentRef } from './index';

/**
 * The streak measure (streak brief 2026-12-27, N920), acceptance 3: the
 * Taylor three-day trade is data, not code. Entry: STREAK(down, 0) of SPY's
 * daily closes is at least 3; Exit: trading days held at least N. The
 * engine then runs it like any other strategy: decided at a bar's close on
 * completed bars, filled at the next session's open with 5 bps.
 */

const INSTRUMENTS = new Map<string, InstrumentRef>([
  [SPY, { symbol: 'SPY', assetClass: 'etf', lotSize: '1' }],
]);

/** The Taylor entry as stored JSON: nothing about "three" or "down" lives in code. */
const TAYLOR_ENTRY = {
  kind: 'comparison',
  id: 'taylor-entry',
  left: {
    kind: 'indicator',
    id: 'taylor-streak',
    name: 'STREAK',
    params: { direction: 'down', minPct: 0 },
    instrumentId: SPY,
    field: 'close',
    interval: '1d',
    adjustment: 'split_and_dividend',
    session: 'regular',
    offset: 0,
  },
  operator: 'gte',
  right: { kind: 'constant', id: 'taylor-x', value: '3' },
};

function taylor(hold: number, entry: unknown = TAYLOR_ENTRY): StrategyDefinition {
  const base = JSON.parse(JSON.stringify(createDefinition(sequentialIds('t')))) as Record<
    string,
    any // eslint-disable-line @typescript-eslint/no-explicit-any
  >;
  base.entry.condition.children = [entry];
  base.entry.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  base.entry.orders = [
    {
      id: 'buy',
      legLabel: 'buy',
      instrumentId: SPY,
      accountId: ACCOUNT,
      side: 'buy',
      quantity: { type: 'units', value: '10', rounding: 'down' },
      orderType: 'market',
      timeInForce: 'day',
      timing: { mode: 'immediate' },
    },
  ];
  base.exit.condition.children = [holdingCondition('held', SPY, 'days_held', 'gte', String(hold))];
  base.exit.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
  base.exit.orders = [{ ...base.entry.orders[0], id: 'sell', legLabel: 'sell', side: 'close' }];
  delete base.risk.trailingStopPct;
  return parseDefinition(base);
}

// Opens differ from closes so the fills show they came from the next open.
const r = (close: number): Row => [close + 0.5, close + 1, close - 1, close];
// Trading days from Thu 2025-01-02 (Jan 9 2025 was a market closure, so it is skipped).
const ROWS: Row[] = [
  r(100), //  0 Jan 2
  r(99), //   1 Jan 3   streak 1
  r(98), //   2 Jan 6   streak 2 (across the weekend)
  r(97), //   3 Jan 7   streak 3 → Entry decided at this close
  r(98), //   4 Jan 8   fill at this open; days held 1
  r(97), //   5 Jan 10  days held 2 → hold-2 Exit decided
  r(96), //   6 Jan 13  hold-2 Exit fills at this open; days held 3
  r(96), //   7 Jan 14  flat: breaks the streak
  r(95), //   8 Jan 15
  r(94), //   9 Jan 16
  r(95), //  10 Jan 17
  r(96), //  11 Jan 21
  r(97), //  12 Jan 22
  r(98), //  13 Jan 23
];

function run(def: StrategyDefinition) {
  const bars = dailyBars('2025-01-02', ROWS);
  const result = simulate({
    definition: def,
    instruments: INSTRUMENTS,
    inputs: inputs('2025-01-02', '2025-01-23', { slippageBps: '5' }),
    data: loaded({ [SPY]: bars }),
  });
  const day = (iso: string) => nyDate(new Date(iso));
  return {
    bars,
    fills: result.fills.map((f) => ({ side: f.side, day: day(f.time), price: f.price })),
  };
}

describe('Taylor three-day trade as data (N920)', () => {
  it('the stored entry parses and keeps x, direction and minPct as data', () => {
    const def = taylor(2);
    const cmp = def.entry.condition.children[0] as unknown as typeof TAYLOR_ENTRY;
    expect(cmp.left.name).toBe('STREAK');
    expect(cmp.left.params).toEqual({ direction: 'down', minPct: 0 });
    expect(cmp.right.value).toBe('3');
  });

  it('enters at the open after the third down close and holds 2 trading days', () => {
    const { bars, fills } = run(taylor(2));
    expect(fills.map((f) => [f.side, f.day])).toEqual([
      ['buy', '2025-01-08'],
      ['close', '2025-01-13'],
    ]);
    // Entry at the open + 5 bps, Exit at the open − 5 bps.
    // The engine prints fills to 4 places (half up).
    const near = (price: string, want: number) =>
      expect(Math.abs(Number(price) - want)).toBeLessThanOrEqual(0.00005 + 1e-9);
    near(fills[0]!.price, bars[4]!.open.toNumber() * 1.0005);
    near(fills[1]!.price, bars[6]!.open.toNumber() * 0.9995);
  });

  it('a flat close breaks the streak: Jan 14 → 16 is only two down closes, so no second trade', () => {
    const { fills } = run(taylor(2));
    expect(fills.filter((f) => f.side === 'buy')).toHaveLength(1);
  });

  it('x is a parameter: at least 2 also enters on the second down close', () => {
    const two = JSON.parse(JSON.stringify(TAYLOR_ENTRY)) as typeof TAYLOR_ENTRY;
    two.right.value = '2';
    const { fills } = run(taylor(2, two));
    expect(fills.filter((f) => f.side === 'buy').map((f) => f.day)).toEqual([
      '2025-01-07', // after Jan 6, the second down close; out at the Jan 10 open
      '2025-01-14', // after Jan 10 and Jan 13, two down closes; out at the Jan 16 open
      '2025-01-17', // after Jan 15 and Jan 16, down again after the flat Jan 14
    ]);
  });

  it('hold 3 and hold 5 exit 3 and 5 trading days after the fill day, that day included', () => {
    expect(run(taylor(3)).fills.map((f) => f.day)).toEqual(['2025-01-08', '2025-01-14']);
    expect(run(taylor(5)).fills.map((f) => f.day)).toEqual(['2025-01-08', '2025-01-16']);
  });

  it('with too little history the condition is false, never an error', () => {
    const bars = dailyBars('2025-01-02', ROWS.slice(0, 3));
    const result = simulate({
      definition: taylor(2),
      instruments: INSTRUMENTS,
      inputs: inputs('2025-01-02', '2025-01-06', { slippageBps: '5' }),
      data: loaded({ [SPY]: bars }),
    });
    expect(result.fills).toEqual([]);
  });
});

describe("the same measure on the strategy's own hourly bars (N920)", () => {
  const HOUR = 3_600_000;
  /** Six hourly bars from the open of each date, closing at the given closes. */
  function hourly(days: Record<string, readonly number[]>): Bar[] {
    return Object.entries(days).flatMap(([date, closes]) => {
      const open = Date.parse(regularSession(date)!.open);
      return closes.map((c, i) => ({
        start: new Date(open + i * HOUR).toISOString(),
        end: new Date(open + (i + 1) * HOUR).toISOString(),
        open: new Decimal(c + 0.25),
        high: new Decimal(c + 1),
        low: new Decimal(c - 1),
        close: new Decimal(c),
        volume: new Decimal(1000),
      }));
    });
  }

  it('counts hourly closes across the overnight gap and fills at the next hourly open', () => {
    const entry = JSON.parse(JSON.stringify(TAYLOR_ENTRY)) as typeof TAYLOR_ENTRY;
    entry.left.interval = '1h';
    const def = taylor(99, entry);
    // Out after two hours: minutes held on hourly bars.
    def.exit.condition.children = [
      {
        ...(holdingCondition('held', SPY, 'minutes_held', 'gte', '120') as object),
        left: {
          kind: 'position',
          id: 'held-value',
          field: 'minutes_held',
          instrumentId: SPY,
          interval: '1h',
          adjustment: 'split_and_dividend',
          session: 'regular',
        },
      } as unknown as (typeof def.exit.condition.children)[number],
    ];
    const bars = hourly({
      // Mon Mar 3 2025: three up hours, then down closes on the 13:30 and 14:30 bars ...
      '2025-03-03': [100, 101, 102, 103, 102, 101],
      // ... and the third on Tue's 9:30 bar, across the night; 10:30 is a fourth.
      '2025-03-04': [100, 99, 100, 101, 102, 103],
    });
    const result = simulate({
      definition: def,
      instruments: INSTRUMENTS,
      inputs: inputs('2025-03-03', '2025-03-04', { interval: '1h', slippageBps: '5' }),
      data: {
        series: new Map([
          [
            seriesKey({
              instrumentId: SPY,
              interval: '1h',
              adjustment: 'split_and_dividend',
              session: 'regular',
            }),
            bars,
          ],
        ]),
        dataVersions: ['test@1'],
        warnings: [],
      },
    });
    const buys = result.fills.filter((f) => f.side === 'buy');
    // 103 → 102 (Mon 13:30 bar), 102 → 101 (Mon 14:30 bar), 101 → 100 (Tue 9:30 bar, overnight):
    // the third hourly down close in a row is at 10:30 ET Tue; Entry fills at the 10:30 bar's open.
    expect(buys.map((f) => f.time)).toEqual([bars[7]!.start]);
    expect(
      Math.abs(Number(buys[0]!.price) - bars[7]!.open.toNumber() * 1.0005),
    ).toBeLessThanOrEqual(0.00005 + 1e-9);
  });
});
