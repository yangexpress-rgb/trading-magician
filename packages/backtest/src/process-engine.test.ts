import {
  assetLeg,
  newWheelDefinition,
  regularSession,
  tradingDays,
  type Bar,
  type ContractListEntry,
  type OptionLeg,
  type PlannedOrder,
  type StrategyDefinition,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { seriesKey, type LoadedData } from './data';
import { simulateProcess } from './process-engine';
import { A, ACCOUNT, INSTRUMENTS, inputs } from './test-utils';

/**
 * Options process back tests (design v0.2, ADR 0132, N447 to N449): the
 * PB1 acceptance checks on made-up contracts and daily bars.
 */

const FROM = '2024-03-01';
const days = tradingDays(FROM, '2024-06-28');
const day = (i: number) => days[i] as string;
const E1 = '2024-04-05'; // day 24
const E2 = '2024-05-03'; // day 44

const contract = (expiry: string, right: 'call' | 'put', strike: number): ContractListEntry => ({
  symbol: `ZZZ${expiry.replaceAll('-', '').slice(2)}${right === 'call' ? 'C' : 'P'}${String(strike * 1000).padStart(8, '0')}`,
  expiry,
  right,
  strike: String(strike),
  multiplier: '100',
  standard: true,
});

const bar = (d: string, open: number, close = open): Bar => {
  const s = regularSession(d);
  if (!s) throw new Error(`${d} is not a session`);
  return {
    start: s.open,
    end: s.close,
    open: new Decimal(open),
    high: new Decimal(Math.max(open, close)),
    low: new Decimal(Math.min(open, close)),
    close: new Decimal(close),
    volume: new Decimal(100),
  };
};

/** Bars for days `from` to `to` (inclusive), each [open, close] from `price(i)`. */
function contractBars(
  from: number,
  to: number,
  price: (i: number) => number | readonly [number, number] | undefined,
): Bar[] {
  const out: Bar[] = [];
  for (let i = from; i <= to; i++) {
    const p = price(i);
    if (p === undefined) continue;
    const [o, c] = typeof p === 'number' ? [p, p] : p;
    out.push(bar(day(i), o, c));
  }
  return out;
}

function underlying(n: number, price: (i: number) => number): LoadedData {
  const series = new Map<string, Bar[]>();
  series.set(
    seriesKey({ instrumentId: A, interval: '1d', adjustment: 'split_only', session: 'regular' }),
    Array.from({ length: n }, (_, i) => bar(day(i), price(i))),
  );
  return { series, dataVersions: ['test@1'], warnings: [] };
}

const spec = (right: 'call' | 'put', strikeRule: OptionLeg['strikeRule']): OptionLeg => ({
  right,
  strikeRule,
  expiryRule: { targetDte: 30, minDte: 1 },
});

/** A Wheel on DEMO-A: an at-the-money put, a call 2% out of the money with the cost floor. */
function wheel(): StrategyDefinition {
  const def = newWheelDefinition({ underlyingId: A, accountId: ACCOUNT });
  def.entry.orders = def.entry.orders.map((o) => ({
    ...o,
    option:
      o.option?.right === 'put'
        ? spec('put', { type: 'atm' })
        : spec('call', { type: 'moneynessPct', pct: 2 }),
  }));
  return def;
}

const leg = (
  id: string,
  label: string,
  side: PlannedOrder['side'],
  option: OptionLeg,
): PlannedOrder => ({
  id,
  legLabel: label,
  instrumentId: A,
  accountId: ACCOUNT,
  side,
  quantity: { type: 'units', value: '1', rounding: 'down' },
  orderType: 'market',
  timeInForce: 'day',
  timing: { mode: 'immediate' },
  option,
});

/** A process of one block, from a Wheel's shell. */
function oneBlock(
  legs: PlannedOrder[],
  block: Partial<NonNullable<StrategyDefinition['process']>['blocks'][number]>,
  units = 1,
): StrategyDefinition {
  const def = wheel();
  const first = legs[0] as PlannedOrder;
  def.entry.orders = legs;
  def.process = {
    units,
    blocks: [
      {
        id: first.id,
        ...(legs.length > 1 ? { legs: legs.map((l) => l.id) } : {}),
        on: { expired: { kind: 'repeat' }, closedEarly: { kind: 'repeat' } },
        ...block,
      },
    ],
  };
  return def;
}

async function run(
  def: StrategyDefinition,
  data: LoadedData,
  list: ContractListEntry[],
  allBars: Record<string, Bar[]>,
  to: string,
  patch: Partial<ReturnType<typeof inputs>> = {},
) {
  const bars = new Map<string, Bar[]>();
  const loads: string[][] = [];
  const result = await simulateProcess({
    definition: def,
    instruments: INSTRUMENTS,
    inputs: inputs(FROM, to, { slippageBps: '0', interval: '1d', ...patch }),
    data,
    contracts: new Map([[A, list]]),
    bars,
    loadBars: async (symbols) => {
      loads.push([...symbols]);
      for (const s of symbols) bars.set(s, allBars[s] ?? []);
    },
    slippagePct: '0',
  });
  return { result, report: result.process!, loads };
}

describe('the Wheel back test (PB1 check 1 and 2)', () => {
  // DEMO-A at 100, down to 90 from day 11 (the put ends in the money), up to 110 from day 30.
  const price = (i: number) => (i < 11 ? 100 : i < 30 ? 90 : 110);
  const P100 = contract(E1, 'put', 100);
  const C100 = contract(E2, 'call', 100);
  const list = [
    P100,
    contract(E1, 'put', 90),
    contract(E1, 'call', 100),
    C100,
    contract(E2, 'call', 95),
    contract(E2, 'put', 100),
  ];
  const all = Object.fromEntries(
    list.map((c) => [
      c.symbol,
      c === C100 ? contractBars(0, 44, () => 1) : contractBars(0, 44, () => 3),
    ]),
  );

  it('sells the put, is assigned at expiry, sells the call above cost, and is called away', async () => {
    const { result, report } = await run(wheel(), underlying(45, price), list, all, day(44));
    // The put: decided at day 0's close, filled at day 1's open for 3.00.
    expect(report.sales[0]).toMatchObject({
      symbol: P100.symbol,
      side: 'sold',
      openedOn: day(1),
      openPrice: '3',
      closedOn: E1,
      outcome: 'assigned',
      result: '300',
    });
    // Assigned: 100 shares at the strike; the unit moves to the call.
    expect(report.shareTrades[0]).toMatchObject({
      on: E1,
      kind: 'assigned',
      shares: 100,
      price: '100',
    });
    expect(report.moves[0]).toMatchObject({
      on: E1,
      text: 'The put is assigned at Block 1 (Sell put), so the run moves to Block 2 (Sell call).',
    });
    // The call: 2% above 90 is 91.80, raised to the shares' cost of 100 by the floor.
    expect(report.sales[1]).toMatchObject({
      symbol: C100.symbol,
      side: 'sold',
      openedOn: day(25),
      openPrice: '1',
      closedOn: E2,
      outcome: 'assigned',
      result: '100',
    });
    expect(report.shareTrades[1]).toMatchObject({
      on: E2,
      kind: 'called_away',
      shares: -100,
      price: '100',
      result: '0',
    });
    expect(report.moves[1]?.text).toBe(
      'The call is called away at Block 2 (Sell call), so the run moves to Block 1 (Sell put).',
    );
    // Premiums of $300 and $100, shares bought and sold at 100: the equity adds up.
    expect(result.metrics.finalEquity).toBe('100400');
    expect(report.sharesHeld).toBe(0);
  });
});

describe('a long straddle, a bought set (PB1)', () => {
  // DEMO-A at 100, then 115 from day 10.
  const price = (i: number) => (i < 10 ? 100 : 115);
  const C = contract(E1, 'call', 100);
  const P = contract(E1, 'put', 100);
  const C2 = contract(E2, 'call', 115);
  const P2 = contract(E2, 'put', 115);
  const all = {
    [C.symbol]: contractBars(0, 24, (i) => (i < 10 ? 3 : 15)),
    [P.symbol]: contractBars(0, 24, (i) => (i < 10 ? 3 : 0.5)),
    [C2.symbol]: contractBars(0, 44, () => 4),
    [P2.symbol]: contractBars(0, 44, () => 4),
  };
  const straddle = () =>
    oneBlock(
      [
        // At least 20 days to expiry, so the set opened again on day 11 takes May's.
        leg('call', 'Buy call', 'buy', {
          ...spec('call', { type: 'atm' }),
          expiryRule: { targetDte: 30, minDte: 20 },
        }),
        leg('put', 'Buy put', 'buy', {
          ...spec('put', { type: 'atm' }),
          expiryRule: { targetDte: 30, minDte: 20 },
        }),
      ],
      { exits: [{ kind: 'optionTarget', id: 't', pct: '50' }] },
    );

  it('takes the 50% target on the set at the next open and opens the set again (check 3)', async () => {
    const { report } = await run(straddle(), underlying(20, price), [C, P, C2, P2], all, day(19));
    // Both legs bought at day 1's open for 3 each.
    expect(
      report.sales.slice(0, 2).map((s) => [s.symbol, s.side, s.openedOn, s.openPrice]),
    ).toEqual([
      [C.symbol, 'bought', day(1), '3'],
      [P.symbol, 'bought', day(1), '3'],
    ]);
    // Day 10's close: 15 + 0.50 against 6 paid is over 50%; both legs close at day 11's open.
    expect(report.sales.slice(0, 2).map((s) => [s.closedOn, s.closePrice, s.outcome])).toEqual([
      [day(11), '15', 'closedEarly'],
      [day(11), '0.5', 'closedEarly'],
    ]);
    expect(report.moves[0]?.on).toBe(day(11));
    expect(report.moves[0]?.text).toMatch(/so the run repeats it\.$/);
    // Decided again at day 11's close, on that day's chain: the 115 strikes.
    expect(report.sales.slice(2).map((s) => [s.symbol, s.openedOn])).toEqual([
      [C2.symbol, day(12)],
      [P2.symbol, day(12)],
    ]);
  });

  it("fetches a pick's neighbouring strikes of the same expiry in one load", async () => {
    // A strike 20% away and another expiry stay out of the first load.
    const far = contract(E1, 'call', 120);
    const { loads } = await run(
      straddle(),
      underlying(20, price),
      [C, P, far, C2, P2],
      all,
      day(19),
    );
    expect(loads[0]).toEqual(expect.arrayContaining([C.symbol, P.symbol]));
    expect(loads[0]).not.toContain(far.symbol);
    expect(loads[0]).not.toContain(C2.symbol);
    // One load for each decision's expiry: April's set at 100, then May's at 115.
    expect(loads).toHaveLength(2);
  });
});

describe('a block exit before expiry (PB1 check 4)', () => {
  it('closes 7 calendar days before expiry: decided on the close of Apr 26, filled at the next open', async () => {
    const C = contract(E2, 'call', 100);
    const def = oneBlock(
      [
        leg('call', 'Buy call', 'buy', {
          ...spec('call', { type: 'atm' }),
          expiryRule: { targetDte: 63, minDte: 1 },
        }),
      ],
      {
        exits: [{ kind: 'optionDte', id: 'd', days: 7 }],
        on: { expired: { kind: 'end' }, closedEarly: { kind: 'end' } },
      },
    );
    const { report } = await run(
      def,
      underlying(45, () => 100),
      [C],
      { [C.symbol]: contractBars(0, 44, () => 2) },
      day(44),
    );
    expect(report.sales[0]?.closedOn).toBe(day(40)); // Apr 29, the open after Apr 26
    expect(day(39)).toBe('2024-04-26');
    expect(report.sales[0]?.outcome).toBe('closedEarly');
    expect(report.sales[0]?.closeWhy).toBe('Closed 7 days before expiry');
  });
});

describe('End (PB1 check 5)', () => {
  it('stops deciding once every unit has ended, and names what is held', async () => {
    const P = contract(E1, 'put', 100);
    const def = oneBlock([leg('put', 'Sell put', 'sell_short', spec('put', { type: 'atm' }))], {
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
    });
    const { report } = await run(
      def,
      underlying(45, (i) => (i < 20 ? 100 : 95)),
      [P, contract(E2, 'put', 100)],
      { [P.symbol]: contractBars(0, 24, () => 2) },
      day(44),
    );
    expect(report.sales).toHaveLength(1);
    expect(report.sales[0]?.outcome).toBe('assigned');
    expect(report.endedReason).toBe(
      'The process ended at Block 1 (Sell put); 100 DEMO-A still held',
    );
    expect(report.finalTracks[0]?.ended).toBe(true);
  });
});

describe('units and cash (PB1 check 6)', () => {
  it('walks two units on their own tracks, bounded by the cash', async () => {
    const C = contract(E1, 'call', 100);
    const def = oneBlock(
      [leg('call', 'Buy call', 'buy', spec('call', { type: 'atm' }))],
      { on: { expired: { kind: 'end' }, closedEarly: { kind: 'end' } } },
      2,
    );
    // $500 buys one call at $3 (× 100), not two.
    const { report } = await run(
      def,
      underlying(10, () => 100),
      [C],
      { [C.symbol]: contractBars(0, 24, () => 3) },
      day(9),
      { initialCapital: '500' },
    );
    expect(report.sales).toHaveLength(1);
    expect(report.sales[0]?.contracts).toBe(1);
    expect(report.decisions[0]?.why[0]).toBe(
      'Block 1 (Buy call): bought 1 of 2: cash available of $500.00 covers 1 at $300.00 each',
    );
  });
});

describe('an order waiting for its contract to trade (PB1 checks 7 and 8)', () => {
  const P = contract(E1, 'put', 100);
  const def = () =>
    oneBlock([leg('put', 'Sell put', 'sell_short', spec('put', { type: 'atm' }))], {
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
    });

  it('waits, places no second order, and fills on the next day with a bar', async () => {
    // The put trades on day 0 (so it can be picked), then not again until day 3.
    const { report, result } = await run(
      def(),
      underlying(10, () => 100),
      [P],
      { [P.symbol]: contractBars(0, 9, (i) => (i === 1 || i === 2 ? undefined : 2)) },
      day(9),
    );
    expect(report.sales).toHaveLength(1);
    expect(report.sales[0]?.openedOn).toBe(day(3));
    expect(result.fills.filter((f) => f.phase === 'entry')).toHaveLength(1);
    expect(report.lapsedOrders).toBe(0);
  });

  it('lapses after 5 trading days without a bar, and the unit decides again', async () => {
    const { report } = await run(
      def(),
      underlying(12, () => 100),
      [P],
      { [P.symbol]: contractBars(0, 11, (i) => (i >= 1 && i <= 5 ? undefined : 2)) },
      day(11),
    );
    expect(report.lapsedOrders).toBe(1);
    // Tried at the opens of days 1 to 5, lapsed at day 5's; decided again at its close.
    expect(report.sales).toHaveLength(1);
    expect(report.sales[0]?.openedOn).toBe(day(6));
  });

  it('rolls on the decision day’s chain: the buy-back and the new put at the same open', async () => {
    const P2 = contract(E2, 'put', 110);
    const roll = oneBlock([leg('put', 'Sell put', 'sell_short', spec('put', { type: 'atm' }))], {
      exits: [{ kind: 'optionRoll', id: 'r', days: 7 }],
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
    });
    // At 110 from day 15, the 100 put is out of the money; Apr 1 (day 20) is 4 days before expiry.
    const { report } = await run(
      roll,
      underlying(25, (i) => (i < 15 ? 100 : 110)),
      [P, P2],
      { [P.symbol]: contractBars(0, 24, () => 1), [P2.symbol]: contractBars(0, 30, () => 4) },
      day(24),
    );
    expect(report.sales[0]?.outcome).toBe('rolled');
    // Mar 28 (day 19) is 8 days out; Apr 1 (day 20) is the first decision within 7.
    expect(report.sales[0]?.closedOn).toBe(day(21));
    // The new put: the 110 strike, at the money on the decision day's close, filled at the same open.
    expect(report.sales[1]).toMatchObject({ symbol: P2.symbol, openedOn: day(21) });
    expect(report.moves).toHaveLength(0);
  });
});

describe('an Asset block (PB1)', () => {
  it('sells the shares an assignment delivered at the next open, and moves on Filled', async () => {
    const P = contract(E1, 'put', 100);
    const def = wheel();
    const put = leg('wheel-put', 'Sell put', 'sell_short', spec('put', { type: 'atm' }));
    def.entry.orders = [put, assetLeg('sell-all', 'sell', put)];
    def.process = {
      units: 1,
      blocks: [
        {
          id: 'wheel-put',
          on: {
            expired: { kind: 'repeat' },
            assigned: { kind: 'block', blockId: 'sell-all' },
            closedEarly: { kind: 'repeat' },
          },
        },
        { id: 'sell-all', kind: 'asset', on: { filled: { kind: 'end' } } },
      ],
    };
    // In the money at expiry (95), then 96 at the next open.
    const { report, result } = await run(
      def,
      underlying(27, (i) => (i < 20 ? 100 : i === 25 ? 96 : 95)),
      [P],
      { [P.symbol]: contractBars(0, 24, () => 2) },
      day(26),
    );
    expect(report.shareTrades.map((t) => [t.on, t.kind, t.shares, t.price, t.result])).toEqual([
      [E1, 'assigned', 100, '100', null],
      [day(25), 'asset_sell', -100, '96', '-400'],
    ]);
    expect(report.moves.map((m) => m.text)).toEqual([
      'The put is assigned at Block 1 (Sell put), so the run moves to Block 2 (Sell shares).',
      'The shares are sold at Block 2 (Sell shares), so the run ends the process there.',
    ]);
    // $200 premium, $400 lost on the shares.
    expect(result.metrics.finalEquity).toBe('99800');
  });
});
