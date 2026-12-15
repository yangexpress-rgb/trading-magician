import type { BacktestFill, BacktestOrder, ConditionBar, PhaseConditionReport } from '@tm/backtest';
import type { BacktestRunDto, BacktestTradeDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import {
  buildCycles,
  cycleCountsLine,
  cycleCounts,
  cyclesCsv,
  endBookOf,
  entryKeyData,
  exitKeyData,
  matchesFilter,
  matchesSearch,
  skippedSignals,
  sortCycles,
} from './backtest-cycles';

type Result = NonNullable<BacktestRunDto['result']>;

const A = 'inst-a';
const day = (d: string, h = 20) => `2023-${d}T${String(h).padStart(2, '0')}:00:00.000Z`;

const order = (p: Partial<BacktestOrder>): BacktestOrder => ({
  cycle: 1,
  phase: 'entry',
  legId: 'buy-a',
  legLabel: 'Buy A',
  instrumentId: A,
  symbol: 'DEMO-A',
  side: 'buy',
  orderType: 'market',
  timeInForce: 'day',
  outcome: 'filled',
  reason: null,
  detail: {},
  decidedAt: null,
  activeFrom: null,
  endedAt: null,
  quantity: '20',
  limitPrice: null,
  stopPrice: null,
  referencePrice: null,
  filledQuantity: '20',
  averagePrice: null,
  fills: 1,
  barsWorking: 0,
  bestPrice: null,
  ...p,
});

const fill = (p: Partial<BacktestFill>): BacktestFill => ({
  time: day('01-01'),
  cycle: 1,
  legId: 'buy-a',
  legLabel: 'Buy A',
  phase: 'entry',
  instrumentId: A,
  symbol: 'DEMO-A',
  side: 'buy',
  quantity: '20',
  price: '100',
  commission: '0',
  slippage: '0',
  ...p,
});

const bar = (time: string, p: Partial<ConditionBar> = {}): ConditionBar => ({
  time,
  truth: false,
  checks: [],
  ...p,
});

const report = (bars: ConditionBar[]): PhaseConditionReport => ({
  condition: {
    kind: 'group',
    id: 'g',
    op: 'and',
    negate: false,
    children: [
      {
        kind: 'comparison',
        id: 'c',
        left: { kind: 'constant', id: 'l', value: '1' },
        operator: 'gt',
        right: { kind: 'constant', id: 'r', value: '0' },
      },
    ],
  },
  evaluated: bars.length,
  trueBars: 0,
  falseBars: 0,
  unknownBars: 0,
  fired: 0,
  comparisons: [],
  bars,
  barsTruncated: false,
});

const trade = (p: Partial<BacktestTradeDto>): BacktestTradeDto => ({
  cycle: 1,
  status: 'closed',
  entryTime: day('01-13', 14),
  exitTime: day('02-06', 14),
  grossPnl: '27.2',
  costs: '0.03',
  netPnl: '27.17',
  returnPct: '0.84',
  legs: [],
  ...p,
});

// The DEMO-A run from the screenshot: cycle 1 closed at a gain, cycle 2 at a
// loss, cycle 3 pending at the end of the test.
function demo(withCycleLinks: boolean): { result: Result; trades: BacktestTradeDto[] } {
  const orders = [
    order({ cycle: 1, decidedAt: day('01-12'), endedAt: day('01-13', 14), averagePrice: '160.82' }),
    order({
      cycle: 1,
      phase: 'exit',
      legId: 'close-a',
      legLabel: 'Close A',
      side: 'sell',
      decidedAt: day('02-03'),
      endedAt: day('02-06', 14),
      averagePrice: '162.18',
    }),
    order({ cycle: 2, decidedAt: day('02-21'), endedAt: day('02-22', 14), averagePrice: '165.70' }),
    order({
      cycle: 2,
      phase: 'exit',
      legId: 'close-a',
      legLabel: 'Close A',
      side: 'sell',
      decidedAt: day('02-22'),
      endedAt: day('02-23', 14),
      averagePrice: '162.26',
    }),
    order({
      cycle: 3,
      decidedAt: day('03-31'),
      outcome: 'working_at_end',
      filledQuantity: '0',
    }),
  ];
  const link = (n: number) => (withCycleLinks ? { cycle: n } : {});
  const entryBars = [
    bar(day('01-11')),
    bar(day('01-12'), { truth: true, outcome: 'fired', ...link(1) }),
    bar(day('02-21'), { truth: true, outcome: 'fired', ...link(2) }),
    bar(day('02-22'), { truth: true, outcome: 'cycle_open' }),
    bar(day('03-31'), { truth: true, outcome: 'fired', ...link(3) }),
  ];
  const exitBars = [
    bar(day('01-13'), { cycle: 1 }),
    bar(day('02-03'), { cycle: 1, truth: true, outcome: 'fired' }),
    bar(day('02-22'), { cycle: 2, truth: true, outcome: 'fired' }),
  ];
  const fills = [
    fill({ cycle: 1, price: '160.82', commission: '0.01', slippage: '0.01' }),
    fill({ cycle: 1, phase: 'exit', side: 'sell', price: '162.18', commission: '0.01' }),
    fill({ cycle: 2, price: '165.70' }),
    fill({ cycle: 2, phase: 'exit', side: 'sell', price: '162.26', commission: '0.08' }),
  ];
  const result = {
    conditions: { entry: report(entryBars), exit: report(exitBars) },
    orders,
    fills,
    symbols: { [A]: 'DEMO-A' },
    contributions: [],
    warnings: [],
    equity: [],
    assumptions: [],
    sharpeMethod: '',
    engineVersion: 'engine@1',
    dataVersions: [],
    ...(withCycleLinks
      ? {
          cycles: [
            {
              cycle: 1,
              instruments: [
                {
                  instrumentId: A,
                  symbol: 'DEMO-A',
                  grossPnl: '27.2',
                  costs: '0.03',
                  netPnl: '27.17',
                },
              ],
            },
            {
              cycle: 2,
              instruments: [
                {
                  instrumentId: A,
                  symbol: 'DEMO-A',
                  grossPnl: '-68.8',
                  costs: '0.08',
                  netPnl: '-68.88',
                },
              ],
            },
          ],
        }
      : {}),
  } as Result;
  const trades = [
    trade({}),
    trade({
      cycle: 2,
      entryTime: day('02-22', 14),
      exitTime: day('02-23', 14),
      grossPnl: '-68.8',
      costs: '0.08',
      netPnl: '-68.88',
      returnPct: '-2.08',
    }),
  ];
  return { result, trades };
}

describe('buildCycles', () => {
  for (const linked of [true, false]) {
    it(`gathers each cycle's Entry, Exit, orders and legs (${linked ? 'new run' : 'older run'})`, () => {
      const { result, trades } = demo(linked);
      const cycles = buildCycles(result, trades);
      expect(cycles.map((c) => [c.cycle, c.status])).toEqual([
        [1, 'closed'],
        [2, 'closed'],
        [3, 'pending'],
      ]);
      const [c1, c2, c3] = cycles;
      expect(c1!.entry.bar?.time).toBe(day('01-12'));
      expect(c1!.exit.bars.map((b) => b.time)).toEqual([day('01-13'), day('02-03')]);
      expect(c1!.exit.bar?.time).toBe(day('02-03'));
      expect(c1!.exit.decidedAt).toBe(day('02-03'));
      expect(c1!.heldDays).toBe(24);
      expect(c1!.exitReason).toBe('condition');
      expect(c1!.legs).toEqual([
        {
          instrumentId: A,
          symbol: 'DEMO-A',
          entryLabels: ['Buy A'],
          exitLabels: ['Close A'],
          quantity: '20',
          entryPrice: '160.82',
          exitPrice: '162.18',
          grossPnl: linked ? '27.2' : '27.21',
          costs: linked ? '0.03' : '0.03',
          netPnl: linked ? '27.17' : '27.18',
          end: null,
        },
      ]);
      expect(c2!.legs[0]!.netPnl).toBe(linked ? '-68.88' : '-68.88');
      // Pending: in the orders but not the trades.
      expect(c3!.trade).toBeNull();
      expect(c3!.entry.bar?.time).toBe(day('03-31'));
      expect(c3!.legs[0]).toMatchObject({ quantity: null, entryPrice: null, netPnl: null });
      expect(c3!.net).toBeNull();
    });
  }

  it('finds the selection round that picked a cycle', () => {
    const { result, trades } = demo(true);
    result.selections = {
      kind: 'ranking',
      metric: null,
      direction: 'desc',
      schedule: 'daily',
      exclusionLabels: {},
      rounds: [
        {
          time: day('01-12'),
          period: '2023-01-12',
          rows: [
            ['DEMO-A', '0.05', true, 1, true, null],
            ['DEMO-B', '0.01', true, 2, false, 'top_n'],
          ],
          entered: ['DEMO-A'],
          exited: [],
        },
      ],
    };
    const [c1, c2] = buildCycles(result, trades);
    expect(c1!.round?.rows).toEqual([['DEMO-A', '0.05', true, 1, true, null]]);
    expect(c2!.round).toBeNull();
  });
});

describe('the cycle list', () => {
  const { result, trades } = demo(true);
  const cycles = buildCycles(result, trades);

  it('counts and filters by result and instrument', () => {
    expect(cycleCounts(cycles)).toMatchObject({
      all: 3,
      closed: 2,
      won: 1,
      lost: 1,
      unfinished: 1,
    });
    expect(cycleCounts(cycles).net).toBeCloseTo(-41.71);
    expect(cycles.filter((c) => matchesFilter(c, 'won')).map((c) => c.cycle)).toEqual([1]);
    expect(cycles.filter((c) => matchesFilter(c, 'lost')).map((c) => c.cycle)).toEqual([2]);
    expect(cycles.filter((c) => matchesFilter(c, 'unfinished')).map((c) => c.cycle)).toEqual([3]);
    expect(cycles.filter((c) => matchesSearch(c, 'demo-a'))).toHaveLength(3);
    expect(cycles.filter((c) => matchesSearch(c, 'NVDA'))).toHaveLength(0);
  });

  it('sorts the biggest loss first and the longest hold first, unfinished last', () => {
    expect(sortCycles(cycles, 'net').map((c) => c.cycle)).toEqual([2, 1, 3]);
    expect(sortCycles(cycles, 'held').map((c) => c.cycle)).toEqual([1, 2, 3]);
    expect(sortCycles(cycles, 'cycle').map((c) => c.cycle)).toEqual([1, 2, 3]);
  });

  it('counts Entry signals that did not open a cycle', () => {
    expect(skippedSignals(result)).toEqual({ cycle_open: 1 });
  });

  it('writes one CSV row per instrument per cycle', () => {
    const lines = cyclesCsv(cycles).trimEnd().split('\r\n');
    expect(lines[0]).toBe(
      'cycle,status,instrument,entry_legs,quantity,entry_decided,entry_filled,entry_price,exit_legs,exit_decided,exit_filled,exit_price,exit_reason,gross_pnl,costs,net_pnl',
    );
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe(
      `1,closed,DEMO-A,Buy A,20,${day('01-12')},${day('01-13', 14)},160.82,Close A,${day('02-03')},${day('02-06', 14)},162.18,condition,27.2,0.03,27.17`,
    );
    expect(lines[2]).toContain(',-68.88');
    expect(lines[3]).toMatch(/^3,pending,DEMO-A,Buy A,,/);
  });
});

describe('key data for each side of a cycle', () => {
  const { result, trades } = demo(true);
  const [c1, c2, c3] = buildCycles(result, trades);

  it('counts the Entry checks since the previous Entry signal', () => {
    const k1 = entryKeyData(c1!, result.fills).conditions!;
    expect([k1.since, k1.checked, k1.trueBars, k1.firstTrue, k1.firedAt]).toEqual([
      null,
      2,
      1,
      day('01-12'),
      day('01-12'),
    ]);
    const k2 = entryKeyData(c2!, result.fills).conditions!;
    expect([k2.since, k2.checked]).toEqual([day('01-12'), 1]);
    // A firing that found a cycle open still ends the window.
    const k3 = entryKeyData(c3!, result.fills).conditions!;
    expect([k3.since, k3.bars.map((b) => b.time)]).toEqual([day('02-22'), [day('03-31')]]);
  });

  it('times the signal to the fill and prices each fill against the last close', () => {
    const c = {
      ...c1!,
      entryOrders: c1!.entryOrders.map((o) => ({ ...o, referencePrice: '160' })),
    };
    const k = entryKeyData(c, result.fills);
    expect(k.timing).toMatchObject({
      signalAt: day('01-12'),
      filledAt: day('01-13', 14),
      daysToFill: 1,
    });
    expect(k.execution[0]).toMatchObject({
      label: 'Buy A',
      fillPrice: '160.82',
      costPct: '0.51',
      commission: '0.01',
      slippage: '0.01',
    });
    const x = exitKeyData(c1!, result.fills);
    expect(x.conditions).toMatchObject({ checked: 2, trueBars: 1, firedAt: day('02-03') });
    expect(x.timing).toMatchObject({ signalAt: day('02-03'), daysToFill: 3 });
    // Covering a short below the last close is a better price.
    const short = {
      ...c1!,
      entryOrders: c1!.entryOrders.map((o) => ({ ...o, side: 'sell_short' as const })),
      exitOrders: c1!.exitOrders.map((o) => ({
        ...o,
        side: 'close' as const,
        referencePrice: '163',
      })),
    };
    expect(exitKeyData(short, result.fills).execution[0]!.costPct).toBe('-0.50');
    // Pending: no fill yet.
    expect(entryKeyData(c3!, result.fills).timing.filledAt).toBeNull();
  });
});

// S00041-ED's run of Nov 30 (Oct 27 – Nov 27, 5-minute bars): one cycle still
// open, stored before the end valuation was (N460).
describe('a cycle open at the end of the test (N460)', () => {
  const SPY = 'spy';
  const end = '2026-11-27T18:00:00.000Z';
  const result = {
    orders: [
      order({
        instrumentId: SPY,
        symbol: 'SPY',
        quantity: '36',
        filledQuantity: '36',
        averagePrice: '724.6571',
        decidedAt: '2026-11-21T21:00:00.000Z',
      }),
    ],
    fills: [
      fill({
        time: '2026-11-23T14:30:00.000Z',
        instrumentId: SPY,
        symbol: 'SPY',
        quantity: '36',
        price: '724.6571',
      }),
    ],
    cycles: [
      {
        cycle: 1,
        instruments: [
          { instrumentId: SPY, symbol: 'SPY', grossPnl: '164.34', costs: '13.04', netPnl: '151.3' },
        ],
      },
    ],
    equity: [
      {
        time: end,
        equity: '100151.3',
        cash: '73912.34',
        grossExposure: '26238.96',
        netExposure: '26238.96',
      },
    ],
  } as unknown as Result;
  const trades = [trade({ status: 'open', exitTime: null, netPnl: '151.3', grossPnl: '164.34' })];

  it('rebuilds the mark of an older run from its P/L and fills', () => {
    const [c] = buildCycles(result, trades);
    const leg = c!.legs[0]!;
    expect(leg.netPnl).toBe('151.3');
    expect(leg.end).toEqual({ quantity: '36', mark: '728.8600', markTime: end, value: '26238.96' });
    expect((Number(leg.end!.mark) * 36).toFixed(2)).toBe('26238.96');
    expect((73912.34 + Number(leg.end!.value)).toFixed(2)).toBe('100151.30');
  });

  it('uses the stored valuation when the run has one', () => {
    const stored = structuredClone(result);
    stored.cycles![0]!.instruments[0]!.end = {
      quantity: '36',
      mark: '728.86',
      markTime: end,
      value: '26238.96',
    };
    expect(buildCycles(stored, trades)[0]!.legs[0]!.end?.mark).toBe('728.86');
  });

  it('gives closed cycles no end valuation', () => {
    const [c] = buildCycles(result, [trade({ status: 'closed' })]);
    expect(c!.legs[0]!.end).toBeNull();
  });

  it('adds the end-of-test book from the last fill row and the final equity point', () => {
    const row = {
      seq: 1,
      on: '2026-11-23',
      kind: 'fill' as const,
      block: null,
      text: 'Entry leg 1: bought 36 SPY at $724.6571',
      change: { label: 'SPY', symbol: 'SPY', qty: 36, price: '724.6571', cashEffect: '-26087.66' },
      after: {
        cash: '73912.34',
        reserved: '0',
        free: '73912.34',
        holdings: [
          {
            label: 'SPY shares',
            symbol: 'SPY',
            qty: 36,
            cost: '724.6571',
            mark: '718.75',
            value: '25875',
          },
        ],
        equity: '99787.34',
        exposure: '25875',
      },
    };
    const book = endBookOf(result, row)!;
    expect(book.on).toBe('2026-11-27');
    expect(book.after.holdings[0]).toMatchObject({ qty: 36, mark: '728.8600', value: '26238.96' });
    expect(book.after.cash).toBe('73912.34');
    expect(book.after.equity).toBe('100151.3');
    expect(endBookOf({ ...result, equity: result.equity }, undefined)).toBeNull();
  });
});

describe('the Cycles section heading (N731)', () => {
  const counts = (closed: number, open: number, notFilled: number) => ({
    all: closed + open + notFilled,
    filled: closed + open,
    closed,
    open,
    notFilled,
    won: 0,
    lost: 0,
    unfinished: open + notFilled,
    net: 0,
  });
  it('splits the total so the filled number matches the summary tile', () => {
    expect(cycleCountsLine(counts(67, 1, 2199))).toBe(
      '2,267 cycles: 68 filled (67 closed, 1 open at the end), 2,199 not filled',
    );
    expect(cycleCountsLine(counts(1366, 2, 0))).toBe(
      '1,368 cycles: 1,368 filled (1,366 closed, 2 open at the end)',
    );
    expect(cycleCountsLine(counts(5, 0, 3))).toBe('8 cycles: 5 filled (all closed), 3 not filled');
    expect(cycleCountsLine(counts(5, 0, 0))).toBe('5 cycles: 5 closed');
  });
});
