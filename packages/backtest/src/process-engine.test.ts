import {
  appDelta,
  assetLeg,
  INDEX_ASSET_CLASS,
  type Comparison,
  type Expr,
  type MarketExpr,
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
import type { OptionMinuteBar } from './options-history';
import { PROCESS_INTRADAY_DAILY_CODE, simulateProcess } from './process-engine';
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
  allMinutes?: Record<string, OptionMinuteBar[]>,
  underlying5m?: Bar[],
) {
  const bars = new Map<string, Bar[]>();
  const loads: string[][] = [];
  const minutes = new Map<string, OptionMinuteBar[]>();
  const result = await simulateProcess({
    ...(allMinutes
      ? {
          intraday: {
            minutes,
            loadMinutes: async (symbols: readonly string[]) => {
              for (const s of symbols) minutes.set(s, allMinutes[s] ?? []);
            },
            ...(underlying5m ? { underlying: underlying5m } : {}),
          },
        }
      : {}),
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
  checkTimeline(result, patch.initialCapital ?? inputs(FROM, to).initialCapital);
  return { result, report: result.process!, loads };
}

/**
 * The timeline's consistency rules (ADR 0133 §7), checked on every run here:
 * one row per fill in the same order, cash continuous from the starting
 * capital, and each date's last row equal to that date's equity point.
 */
function checkTimeline(result: Awaited<ReturnType<typeof simulateProcess>>, initial: string) {
  const timeline = result.process?.timeline ?? [];
  expect(timeline).toHaveLength(result.fills.length);
  let cash = new Decimal(initial);
  timeline.forEach((row, i) => {
    const fill = result.fills[i]!;
    expect(row.seq).toBe(i + 1);
    expect(
      fill.time.startsWith(row.on) ||
        regularSession(row.on)?.close === fill.time ||
        regularSession(row.on)?.open === fill.time,
    ).toBe(true);
    expect(row.change.symbol).toBe(fill.symbol);
    expect(Math.abs(row.change.qty)).toBe(Number(fill.quantity));
    cash = cash.plus(row.change.cashEffect);
    expect(new Decimal(row.after.cash).minus(cash).abs().lte('0.01')).toBe(true);
    cash = new Decimal(row.after.cash);
    expect(new Decimal(row.after.free).toString()).toBe(
      new Decimal(row.after.cash).minus(row.after.reserved).toString(),
    );
  });
  const lastOfDay = new Map(timeline.map((r) => [r.on, r] as const));
  for (const [on, row] of lastOfDay) {
    const point = result.equity.find((e) => e.time === regularSession(on)?.close);
    expect(point?.equity).toBe(row.after.equity);
    expect(point?.grossExposure).toBe(row.after.exposure);
  }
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

describe('the credit-multiple stop on a single sold put (N640)', () => {
  it('closes once buying the put back costs 2 × the credit, and not below it', async () => {
    const P95 = contract(E1, 'put', 95);
    const def = oneBlock(
      [leg('p', 'Sell put', 'sell_short', spec('put', { type: 'moneynessPct', pct: 5 }))],
      {
        exits: [{ kind: 'optionStop', id: 'p-stop', multiple: '2' }],
        on: {
          expired: { kind: 'end' },
          assigned: { kind: 'end' },
          closedEarly: { kind: 'end' },
        },
      },
    );
    // Sold for 2 a share at day 1's open; closes 3.99 on day 7 (below), 4 on day 8 (the trigger).
    const { report } = await run(
      def,
      underlying(25, (i) => (i >= 7 ? 93 : 100)),
      [P95],
      { [P95.symbol]: contractBars(0, 24, (i) => (i === 7 ? 3.99 : i >= 8 ? 4 : 2)) },
      day(24),
    );
    expect(report.sales).toHaveLength(1);
    expect(report.sales[0]).toMatchObject({
      outcome: 'closedEarly',
      closeWhy:
        'Stop: The buy-back cost reached 2 × the credit ($4.00 against a credit of $2.00 a share; net loss $2.00 a share)',
      closedOn: day(9),
    });
  });

  it('does not fire while the buy-back stays below 2 × the credit', async () => {
    const P95 = contract(E1, 'put', 95);
    const def = oneBlock(
      [leg('p', 'Sell put', 'sell_short', spec('put', { type: 'moneynessPct', pct: 5 }))],
      {
        exits: [{ kind: 'optionStop', id: 'p-stop', multiple: '2' }],
        on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
      },
    );
    const { report } = await run(
      def,
      underlying(25, () => 100),
      [P95],
      { [P95.symbol]: contractBars(0, 24, (i) => (i >= 5 && i < 23 ? 3.99 : 2)) },
      day(24),
    );
    expect(report.sales[0]?.outcome).toBe('expired');
    expect(report.sales[0]?.closeWhy ?? '').not.toMatch(/Stop/);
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
      'Block 1 (Buy call): sized 1 of 2 to buy: cash available of $500.00 covers 1 at $300.00 each',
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

  it("N720: a roll's replacement the gate lets in keeps its reading, marked as the roll's", async () => {
    const P2 = contract(E2, 'put', 110);
    const roll = oneBlock([leg('put', 'Sell put', 'sell_short', spec('put', { type: 'atm' }))], {
      exits: [{ kind: 'optionRoll', id: 'r', days: 7 }],
      ivGate: { minPercentile: 30 },
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
    });
    const data = underlying(25, (i) => (i < 15 ? 100 : 110));
    const reading = (i: number, pct: number) => ({
      asOfDate: day(i),
      values: { iv_percentile_252d: pct } as never,
      source: 'recorded' as const,
      ivHistoryDays: 200,
    });
    data.options = new Map([[A, [reading(0, 50), reading(19, 44), reading(20, 41)]]]);
    const { report } = await run(
      roll,
      data,
      [P, P2],
      { [P.symbol]: contractBars(0, 24, () => 1), [P2.symbol]: contractBars(0, 30, () => 4) },
      day(24),
    );
    expect(report.sales[1]).toMatchObject({ symbol: P2.symbol, openedOn: day(21) });
    expect(report.readings?.entries.map((e) => e.ivGate)).toEqual([
      { percentile: 50, asOf: day(0), range: 'the range from 30' },
      { percentile: 41, asOf: day(20), range: 'the range from 30', rolled: true },
    ]);
  });

  it('R-a (N717): a roll whose replacement the IV gate refuses says so, with the reading and the bound', async () => {
    const P2 = contract(E2, 'put', 110);
    const roll = oneBlock([leg('put', 'Sell put', 'sell_short', spec('put', { type: 'atm' }))], {
      exits: [{ kind: 'optionRoll', id: 'r', days: 7 }],
      ivGate: { minPercentile: 30 },
      on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
    });
    const data = underlying(25, (i) => (i < 15 ? 100 : 110));
    const reading = (i: number, pct: number) => ({
      asOfDate: day(i),
      values: { iv_percentile_252d: pct } as never,
      source: 'recorded' as const,
      ivHistoryDays: 200,
    });
    data.options = new Map([
      [A, [reading(0, 50), reading(18, 12), reading(19, 12), reading(20, 12)]],
    ]);
    const { report } = await run(
      roll,
      data,
      [P, P2],
      { [P.symbol]: contractBars(0, 24, () => 1), [P2.symbol]: contractBars(0, 30, () => 4) },
      day(22),
    );
    expect(report.sales).toHaveLength(1);
    expect(report.sales[0]).toMatchObject({ outcome: 'rolled', closedOn: day(21) });
    expect(report.decisions.find((d) => d.on === day(20))?.why).toContain(
      `Block 1 (Sell put): rolled out; the replacement sat out: DEMO-A's IV percentile 12 on ${day(20)} is below 30`,
    );
    expect(report.ivGate?.sitOuts[0]).toMatchObject({
      on: day(20),
      rolled: true,
      outside: 'below',
    });
    // The next day is an ordinary sit-out.
    expect(report.decisions.find((d) => d.on === day(21))?.why[0]).toMatch(
      /^Block 1 \(Sell put\): sat out/,
    );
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

describe('sold sets (PB2, ADR 0129 replayed)', () => {
  // A put credit spread on DEMO-A: sell the 100 put, buy the 95 put, one set.
  const P100 = contract(E1, 'put', 100);
  const P95 = contract(E1, 'put', 95);
  const spread = (
    block: Partial<NonNullable<StrategyDefinition['process']>['blocks'][number]> = {},
    units = 1,
  ) =>
    oneBlock(
      [
        leg('short', 'Sell put', 'sell_short', spec('put', { type: 'atm' })),
        leg('long', 'Buy put', 'buy', spec('put', { type: 'moneynessPct', pct: 5 })),
      ],
      {
        on: { expired: { kind: 'end' }, closedEarly: { kind: 'end' }, assigned: { kind: 'end' } },
        ...block,
      },
      units,
    );

  it('opens as one order: a leg with no trade holds the whole set to the next open (O292)', async () => {
    const price = (i: number) => (i === 0 ? 100 : 110);
    const { report } = await run(
      spread(),
      underlying(25, price),
      [P100, P95],
      {
        [P100.symbol]: contractBars(0, 24, () => 3),
        [P95.symbol]: contractBars(0, 24, (i) => (i === 1 ? undefined : 1)),
      },
      day(5),
    );
    expect(report.sales.map((s) => [s.symbol, s.side, s.openedOn])).toEqual([
      [P100.symbol, 'sold', day(2)],
      [P95.symbol, 'bought', day(2)],
    ]);
  });

  it('is never assigned: in the money at expiry, every leg closes at the close (D3, O293)', async () => {
    // DEMO-A at 100, then 90 from day 11: the short put ends 10 in the money, far from the 2% rule.
    const price = (i: number) => (i < 11 ? 100 : 90);
    const { report, result } = await run(
      spread(),
      underlying(25, price),
      [P100, P95],
      {
        [P100.symbol]: contractBars(0, 24, (i) => (i < 11 ? 3 : 10)),
        [P95.symbol]: contractBars(0, 24, (i) => (i < 11 ? 1 : 5)),
      },
      day(24),
    );
    expect(report.shareTrades).toEqual([]);
    expect(report.sales.map((s) => [s.closedOn, s.closePrice, s.outcome, s.closeWhy])).toEqual([
      [E1, '10', 'expired', 'Closed before expiry'],
      [E1, '5', 'expired', 'Closed before expiry'],
    ]);
    // A credit of 2, a cost of 5 to close: 300 lost on the set.
    expect(report.sales.map((s) => s.result)).toEqual(['-700', '400']);
    expect(report.moves[0]?.text).toMatch(/expir/);
    expect(result.warnings.map((w) => w.code)).toContain('process_sold_set_never_assigned');
  });

  it('closes the session before expiry while a short leg is within 2% of the price (O293)', async () => {
    const { report } = await run(
      spread(),
      underlying(25, () => 100),
      [P100, P95],
      {
        [P100.symbol]: contractBars(0, 24, () => 3),
        [P95.symbol]: contractBars(0, 24, () => 1),
      },
      day(24),
    );
    // Decided on day 23's close (E1 is day 24), filled at E1's open, counted as Expired.
    expect(report.sales.map((s) => [s.closedOn, s.outcome])).toEqual([
      [E1, 'expired'],
      [E1, 'expired'],
    ]);
    expect(report.sales[0]?.closeWhy).toMatch(/short put at 100 was within 2% of the price/);
  });

  it('takes its profit target on the credit captured (O296)', async () => {
    // Credit 3 − 1 = 2. On day 8 closing costs 1.20 − 0.30 = 0.90: 55% of the credit kept.
    const { report } = await run(
      spread({ exits: [{ kind: 'optionTarget', id: 't', pct: '50' }] }),
      underlying(25, () => 100),
      [P100, P95],
      {
        [P100.symbol]: contractBars(0, 24, (i) => (i < 8 ? 3 : 1.2)),
        [P95.symbol]: contractBars(0, 24, (i) => (i < 8 ? 1 : 0.3)),
      },
      day(20),
    );
    expect(report.sales.map((s) => [s.closedOn, s.outcome, s.closeWhy])).toEqual([
      [day(9), 'closedEarly', 'Profit target of 50.00% reached'],
      [day(9), 'closedEarly', 'Profit target of 50.00% reached'],
    ]);
  });

  it('rolls whole while its short leg is out of the money, on the decision day’s chain (O296)', async () => {
    const P110 = contract(E2, 'put', 110);
    const P105 = contract(E2, 'put', 105);
    const { report } = await run(
      spread({ exits: [{ kind: 'optionRoll', id: 'r', days: 7 }] }),
      underlying(25, (i) => (i < 15 ? 100 : 110)),
      [P100, P95, P110, P105],
      {
        [P100.symbol]: contractBars(0, 24, () => 1),
        [P95.symbol]: contractBars(0, 24, () => 0.2),
        [P110.symbol]: contractBars(0, 30, () => 4),
        [P105.symbol]: contractBars(0, 30, () => 2),
      },
      day(24),
    );
    // Apr 1 (day 20) is the first decision within 7 days: both legs bought back at day 21's open.
    expect(report.sales.slice(0, 2).map((s) => [s.closedOn, s.outcome])).toEqual([
      [day(21), 'rolled'],
      [day(21), 'rolled'],
    ]);
    expect(report.sales.slice(2).map((s) => [s.symbol, s.openedOn])).toEqual([
      [P110.symbol, day(21)],
      [P105.symbol, day(21)],
    ]);
    expect(report.moves).toHaveLength(0);
  });

  it('never rolls while its short leg is in the money', async () => {
    const { report } = await run(
      spread({ exits: [{ kind: 'optionRoll', id: 'r', days: 7 }] }),
      underlying(25, (i) => (i < 15 ? 100 : 90)),
      [P100, P95],
      { [P100.symbol]: contractBars(0, 24, () => 10), [P95.symbol]: contractBars(0, 24, () => 5) },
      day(24),
    );
    expect(report.sales.map((s) => [s.closedOn, s.outcome])).toEqual([
      [E1, 'expired'],
      [E1, 'expired'],
    ]);
  });

  it('opens an iron butterfly as one set of four and closes it whole', async () => {
    const C100 = contract(E1, 'call', 100);
    const C105 = contract(E1, 'call', 105);
    const def = oneBlock(
      [
        leg('sp', 'Sell put', 'sell_short', spec('put', { type: 'atm' })),
        leg('bp', 'Buy put', 'buy', spec('put', { type: 'moneynessPct', pct: 5 })),
        leg('sc', 'Sell call', 'sell_short', spec('call', { type: 'atm' })),
        leg('bc', 'Buy call', 'buy', spec('call', { type: 'moneynessPct', pct: 5 })),
      ],
      { on: { expired: { kind: 'end' }, closedEarly: { kind: 'end' }, assigned: { kind: 'end' } } },
    );
    const { report } = await run(
      def,
      underlying(25, (i) => (i < 11 ? 100 : 103)),
      [P100, P95, C100, C105],
      {
        [P100.symbol]: contractBars(0, 24, () => 3),
        [P95.symbol]: contractBars(0, 24, () => 1),
        [C100.symbol]: contractBars(0, 24, (i) => (i < 11 ? 3 : 3.5)),
        [C105.symbol]: contractBars(0, 24, () => 1),
      },
      day(24),
    );
    expect(report.sales.map((s) => [s.symbol, s.side, s.openedOn])).toEqual([
      [P100.symbol, 'sold', day(1)],
      [P95.symbol, 'bought', day(1)],
      [C100.symbol, 'sold', day(1)],
      [C105.symbol, 'bought', day(1)],
    ]);
    // At 103 the short call is in the money but more than 2% away: held to expiry day's close.
    expect(new Set(report.sales.map((s) => `${s.closedOn} ${s.outcome}`))).toEqual(
      new Set([`${E1} expired`]),
    );
    expect(report.shareTrades).toEqual([]);
  });

  it("reserves the set's width in the cash, not the short put's strike (N435)", async () => {
    // $700 covers one set's $500 reserve (width 5 × 100), not two.
    const { report } = await run(
      spread({}, 2),
      underlying(25, () => 100),
      [P100, P95],
      { [P100.symbol]: contractBars(0, 24, () => 3), [P95.symbol]: contractBars(0, 24, () => 1) },
      day(5),
      { initialCapital: '700' },
    );
    expect(report.sales.map((s) => s.contracts)).toEqual([1, 1]);
    // The open set keeps its reserve: $700 + $300 credit − $100 paid − $500 leaves $400.
    expect(report.decisions[1]?.why[0]).toMatch(/cash available of \$400\.00 covers 0/);
    expect(report.decisions[0]?.why).toContain(
      "Block 1 (Sell put + Buy put): sized 1 set of 2: cash available of $700.00 covers 1 at the set's reserve of $500.00 each",
    );
  });
});

describe('the position timeline (ADR 0133, N451)', () => {
  it('BF-P1: a Wheel cycle, row by row', async () => {
    const price = (i: number) => (i < 11 ? 100 : i < 30 ? 90 : 110);
    const P100 = contract(E1, 'put', 100);
    const C100 = contract(E2, 'call', 100);
    const list = [P100, contract(E1, 'put', 90), C100, contract(E2, 'call', 95)];
    const all = Object.fromEntries(
      list.map((c) => [
        c.symbol,
        c === C100 ? contractBars(0, 44, () => 1) : contractBars(0, 44, () => 3),
      ]),
    );
    const { report } = await run(wheel(), underlying(45, price), list, all, day(44));
    const rows = report.timeline ?? [];
    expect(rows.map((r) => [r.on, r.kind])).toEqual([
      [day(1), 'open'],
      [E1, 'assigned'],
      [day(25), 'open'],
      [E2, 'called_away'],
    ]);
    // The put sold: $300 in, the strike's $10,000 held against it.
    expect(rows[0]).toMatchObject({
      text: expect.stringMatching(/^Sold 1 .+ at \$3$/),
      change: { symbol: P100.symbol, qty: -1, price: '3', cashEffect: '300' },
      after: {
        cash: '100300',
        reserved: '10000',
        free: '90300',
        holdings: [{ symbol: P100.symbol, qty: -1, cost: '3', mark: '3', value: '-300' }],
        equity: '100000',
        exposure: '300',
      },
    });
    // Assigned: one row, the put gone and 100 shares in at the strike.
    expect(rows[1]).toMatchObject({
      text: expect.stringMatching(/^Assigned 1 .+: bought 100 DEMO-A shares at \$100$/),
      change: { qty: 100, price: '100', cashEffect: '-10000' },
      after: {
        cash: '90300',
        reserved: '0',
        free: '90300',
        holdings: [{ label: 'DEMO-A shares', qty: 100, cost: '100', mark: '90', value: '9000' }],
        equity: '99300',
      },
    });
    // The call sold against the shares: nothing held back for it.
    expect(rows[2]?.after).toMatchObject({
      cash: '90400',
      reserved: '0',
      holdings: [
        { label: 'DEMO-A shares', qty: 100 },
        { symbol: C100.symbol, qty: -1, cost: '1', mark: '1', value: '-100' },
      ],
      equity: '99300',
    });
    // Called away: flat, the cash final.
    expect(rows[3]).toMatchObject({
      change: { qty: -100, cashEffect: '10000' },
      after: { cash: '100400', reserved: '0', holdings: [], equity: '100400', exposure: '0' },
    });
  });

  it('BF-P2: a bought set whose put leg waits a day shows the half-set honestly', async () => {
    const C = contract(E1, 'call', 100);
    const P = contract(E1, 'put', 100);
    const def = oneBlock(
      [
        leg('call', 'Buy call', 'buy', spec('call', { type: 'atm' })),
        leg('put', 'Buy put', 'buy', spec('put', { type: 'atm' })),
      ],
      {
        on: { expired: { kind: 'end' }, closedEarly: { kind: 'end' } },
        exits: [{ kind: 'optionTarget', id: 't', pct: '50' }],
      },
    );
    const { report } = await run(
      def,
      underlying(20, (i) => (i < 10 ? 100 : 115)),
      [C, P],
      {
        [C.symbol]: contractBars(0, 24, (i) => (i < 10 ? 3 : 15)),
        [P.symbol]: contractBars(0, 24, (i) => (i === 1 ? undefined : i < 10 ? 3 : 0.5)),
      },
      day(19),
    );
    const rows = report.timeline ?? [];
    expect(rows.map((r) => [r.on, r.kind, r.change.symbol])).toEqual([
      [day(1), 'open', C.symbol],
      [day(2), 'open', P.symbol],
      [day(11), 'close', C.symbol],
      [day(11), 'close', P.symbol],
    ]);
    expect(rows[0]?.after.holdings.map((h) => h.symbol)).toEqual([C.symbol]);
    expect(rows[1]?.after.holdings.map((h) => h.symbol)).toEqual([C.symbol, P.symbol]);
    expect(rows[2]).toMatchObject({ reason: 'closedEarly', change: { qty: -1, price: '15' } });
    expect(rows[2]?.after.holdings.map((h) => h.symbol)).toEqual([P.symbol]);
    expect(rows[3]?.after).toMatchObject({ holdings: [], cash: '100950', equity: '100950' });
  });

  it('BF-P3: a sold set holds its reserve while open and releases it on the profit target', async () => {
    const P100 = contract(E1, 'put', 100);
    const P95 = contract(E1, 'put', 95);
    const def = oneBlock(
      [
        leg('short', 'Sell put', 'sell_short', spec('put', { type: 'atm' })),
        leg('long', 'Buy put', 'buy', spec('put', { type: 'moneynessPct', pct: 5 })),
      ],
      {
        on: { expired: { kind: 'end' }, closedEarly: { kind: 'end' }, assigned: { kind: 'end' } },
        exits: [{ kind: 'optionTarget', id: 't', pct: '50' }],
      },
    );
    const { report } = await run(
      def,
      underlying(25, () => 100),
      [P100, P95],
      {
        [P100.symbol]: contractBars(0, 24, (i) => (i < 8 ? 3 : 1.2)),
        [P95.symbol]: contractBars(0, 24, (i) => (i < 8 ? 1 : 0.3)),
      },
      day(20),
    );
    const rows = report.timeline ?? [];
    expect(rows.map((r) => [r.on, r.kind, r.after.reserved])).toEqual([
      [day(1), 'open', '500'],
      [day(1), 'open', '500'],
      [day(9), 'close', '0'],
      [day(9), 'close', '0'],
    ]);
    // Sold for 3, bought for 1: $200 credit. Closed for 1.20 − 0.30: $90 paid.
    expect(rows[1]?.after).toMatchObject({ cash: '100200', free: '99700' });
    expect(rows[3]?.after).toMatchObject({ cash: '100110', holdings: [], equity: '100110' });
  });

  it('BF-P4: a sold put expiring worthless and a bought call settled at its value', async () => {
    const endAt = {
      expired: { kind: 'end' },
      assigned: { kind: 'end' },
      closedEarly: { kind: 'end' },
    } as const;
    const P90 = contract(E1, 'put', 90);
    const sold = await run(
      oneBlock(
        [leg('p', 'Sell put', 'sell_short', spec('put', { type: 'moneynessPct', pct: 10 }))],
        {
          on: endAt,
        },
      ),
      underlying(25, () => 100),
      [P90],
      { [P90.symbol]: contractBars(0, 24, () => 1) },
      day(24),
    );
    expect(sold.report.timeline?.at(-1)).toMatchObject({
      on: E1,
      kind: 'expired',
      text: 'Expired worthless: 1 DEMO-A 90 put, expiring Fri Apr 5',
      change: { symbol: P90.symbol, qty: 1, price: '0', cashEffect: '0' },
      after: { cash: '100100', reserved: '0', holdings: [], equity: '100100' },
    });

    // The call does not trade on expiry day: settled at its value on the close, 5.
    const C95 = contract(E1, 'call', 95);
    const bought = await run(
      oneBlock([leg('c', 'Buy call', 'buy', spec('call', { type: 'moneynessPct', pct: -5 }))], {
        on: endAt,
      }),
      underlying(25, () => 100),
      [C95],
      { [C95.symbol]: contractBars(0, 23, () => 6) },
      day(24),
    );
    expect(bought.report.timeline?.at(-1)).toMatchObject({
      on: E1,
      kind: 'expired',
      text: 'Settled at its value on expiry: sold 1 DEMO-A 95 call, expiring Fri Apr 5 at $5',
      change: { symbol: C95.symbol, qty: -1, price: '5', cashEffect: '500' },
      after: { cash: '99900', holdings: [], equity: '99900' },
    });
  });
});

describe('an undefined-risk sold set (P0a, N560, ADR 0154)', () => {
  // A short straddle on DEMO-A at 100: the 100 put and the 100 call sold as one set.
  const P100 = contract(E1, 'put', 100);
  const C100 = contract(E1, 'call', 100);
  const straddle = (allow: boolean, units = 1) =>
    oneBlock(
      [
        leg('sp', 'Sell put', 'sell_short', spec('put', { type: 'atm' })),
        leg('sc', 'Sell call', 'sell_short', spec('call', { type: 'atm' })),
      ],
      {
        on: { expired: { kind: 'end' }, closedEarly: { kind: 'end' }, assigned: { kind: 'end' } },
        ...(allow ? { allowUndefinedRisk: true } : {}),
      },
      units,
    );
  const bars = {
    [P100.symbol]: contractBars(0, 24, () => 3),
    [C100.symbol]: contractBars(0, 24, () => 3),
  };

  it('opens with permission, sized at its stress loss: 15% of 100 × 100 = $1,500 a set', async () => {
    const { report } = await run(
      straddle(true, 2),
      underlying(25, () => 100),
      [P100, C100],
      bars,
      day(5),
      {
        initialCapital: '2000',
      },
    );
    // $2,000 covers one set's $1,500 stress loss, not two.
    expect(report.sales.map((s) => [s.symbol, s.side, s.contracts])).toEqual([
      [P100.symbol, 'sold', 1],
      [C100.symbol, 'sold', 1],
    ]);
    expect(report.decisions[0]?.why).toContain(
      "Block 1 (Sell put + Sell call): sized 1 set of 2: cash available of $2,000.00 covers 1 at the set's reserve of $1,500.00 each",
    );
  });

  it('an entry the cash cannot fund is refused and recorded', async () => {
    const { report } = await run(
      straddle(true),
      underlying(25, () => 100),
      [P100, C100],
      bars,
      day(5),
      {
        initialCapital: '1000',
      },
    );
    expect(report.sales).toEqual([]);
    expect(report.decisions[0]?.why.join(' ')).toMatch(
      /covers 0 at the set's reserve of \$1,500\.00/,
    );
  });

  it('the IV gate (N566) sits out unknown and low readings, recorded, and opens at 50 or more', async () => {
    const def = straddle(true);
    def.process!.blocks[0]!.ivGate = { minPercentile: 50 };
    const signal = (i: number, pct: number | null, history: number) => ({
      asOfDate: day(i),
      values: { iv_percentile_252d: pct } as never,
      source: 'recorded' as const,
      ivHistoryDays: history,
    });
    // Days 0–2 warming up, day 3 at 40, day 4 at exactly 50.
    const data = underlying(25, () => 100);
    data.options = new Map([
      [
        A,
        [
          signal(0, null, 117),
          signal(1, null, 118),
          signal(2, null, 119),
          signal(3, 40, 120),
          signal(4, 50, 121),
        ],
      ],
    ]);
    const { report } = await run(def, data, [P100, C100], bars, day(8), {
      initialCapital: '2000',
    });
    expect(report.sales[0]?.openedOn).toBe(day(5));
    expect(report.decisions.map((d) => [d.on, d.why])).toEqual([
      [
        day(0),
        [
          `Block 1 (Sell put + Sell call): sat out: DEMO-A's IV percentile is unknown on ${day(0)}: 117 of the 120 days of IV history it needs`,
        ],
      ],
      [day(1), [expect.stringContaining('118 of the 120 days')]],
      [day(2), [expect.stringContaining('119 of the 120 days')]],
      [
        day(3),
        [
          `Block 1 (Sell put + Sell call): sat out: DEMO-A's IV percentile 40 on ${day(3)} is below 50`,
        ],
      ],
    ]);
    expect(report.ivGate).toMatchObject({
      unknownDays: 3,
      belowDays: 1,
      firstKnown: day(3),
    });
  });

  /** IV gate range brief v0.1 §6 (N716–N718): one reading a day, 0 to 9. */
  const gated = async (
    gate: { minPercentile?: number; maxPercentile?: number },
    readings: (number | null | 'none')[],
  ) => {
    const def = straddle(true);
    def.process!.blocks[0]!.ivGate = gate as never;
    const data = underlying(25, () => 100);
    data.options = new Map([
      [
        A,
        readings.flatMap((pct, i) =>
          pct === 'none'
            ? []
            : [
                {
                  asOfDate: day(i),
                  values: { iv_percentile_252d: pct } as never,
                  source: 'recorded' as const,
                  ivHistoryDays: 200,
                },
              ],
        ),
      ],
    ]);
    return run(def, data, [P100, C100], bars, day(8), { initialCapital: '2000' });
  };

  it('C1: a ceiling of 30 skips the days above it, each naming the reading and the bound', async () => {
    const { report, result } = await gated({ maxPercentile: 30 }, [62, 45, 25]);
    expect(report.sales[0]?.openedOn).toBe(day(3));
    expect(report.decisions.map((d) => d.why)).toEqual([
      [
        `Block 1 (Sell put + Sell call): sat out: DEMO-A's IV percentile 62 on ${day(0)} is above 30, outside the range up to 30`,
      ],
      [
        `Block 1 (Sell put + Sell call): sat out: DEMO-A's IV percentile 45 on ${day(1)} is above 30, outside the range up to 30`,
      ],
    ]);
    expect(report.ivGate).toMatchObject({ unknownDays: 0, belowDays: 2, aboveDays: 2 });
    // B1 (N718): the run says what the gate judged.
    expect(result.assumptions.find((a) => a.startsWith('The IV percentile gate'))).toBe(
      `The IV percentile gate reads the underlying's stored IV percentile (1 year), known only after 120 days of IV history; a day with no stored row carries the last reading up to 5 trading days, and a stored row with no percentile is unknown. Unknown sits the block out: 0 decisions sat out unknown, it first read a percentile on ${day(0)}; a known reading fell outside the range on 2 decisions.`,
    );
  });

  it('C2 + C3: a band of 20 to 40 skips below and above, and enters on a bound', async () => {
    const { report } = await gated({ minPercentile: 20, maxPercentile: 40 }, [10, 55, 40]);
    expect(report.sales[0]?.openedOn).toBe(day(3));
    expect(report.decisions.slice(0, 2).map((d) => d.why[0])).toEqual([
      `Block 1 (Sell put + Sell call): sat out: DEMO-A's IV percentile 10 on ${day(0)} is below 20, outside the range 20 to 40`,
      `Block 1 (Sell put + Sell call): sat out: DEMO-A's IV percentile 55 on ${day(1)} is above 40, outside the range 20 to 40`,
    ]);
    expect(report.ivGate).toMatchObject({ belowDays: 2, aboveDays: 1 });
  });

  it('N720: the entry the gate let in keeps the reading it passed on; an ungated entry keeps none', async () => {
    const { report } = await gated({ maxPercentile: 30 }, [62, 45, 25]);
    expect(report.readings?.entries[0]).toMatchObject({
      decidedOn: day(2),
      ivGate: { percentile: 25, asOf: day(2), range: 'the range up to 30' },
    });
    const plain = await run(
      straddle(true),
      underlying(25, () => 100),
      [P100, C100],
      bars,
      day(8),
      {
        initialCapital: '2000',
      },
    );
    expect(plain.report.readings?.entries[0]).not.toHaveProperty('ivGate');
  });

  it('C5: a missing row carries the last reading; a stored row with no percentile is unknown at once', async () => {
    // Only day 0 has a row: days 1 to 5 carry it (5 trading days old at most), days 6 to 8 are unknown.
    const carried = await gated({ minPercentile: 30 }, [20]);
    expect(carried.report.decisions.map((d) => d.why[0])).toEqual([
      ...Array.from({ length: 6 }, () =>
        expect.stringContaining(`IV percentile 20 on ${day(0)} is below 30`),
      ),
      ...Array.from({ length: 3 }, () =>
        expect.stringContaining('unknown: no stored reading in the last 5 trading days'),
      ),
    ]);
    expect(carried.report.ivGate).toMatchObject({ unknownDays: 3, belowDays: 6 });
    // A row stored with no percentile does not fall back to the day before.
    const stored = await gated({ minPercentile: 60 }, [50, null, 70]);
    expect(stored.report.decisions[1]?.why[0]).toContain(
      `sat out: DEMO-A's IV percentile is unknown on ${day(1)}`,
    );
  });

  it('the credit-multiple stop (N565) closes the set once buying it back costs 2 × the credit', async () => {
    const def = straddle(true);
    const block = def.process!.blocks[0]!;
    block.exits = [{ kind: 'optionStop', id: 'stop', multiple: '2' }];
    // Sold for 3 + 3 = 6 a share; on day 8 the call closes at 9 and the put at 3: 12, the trigger.
    const { report } = await run(
      def,
      underlying(25, (i) => (i >= 8 ? 106 : 100)),
      [P100, C100],
      {
        [P100.symbol]: contractBars(0, 24, () => 3),
        [C100.symbol]: contractBars(0, 24, (i) => (i === 7 ? 8.99 : i >= 8 ? 9 : 3)),
      },
      day(12),
      { initialCapital: '2000' },
    );
    expect(report.sales.map((s) => [s.legLabel, s.outcome, s.closeWhy])).toEqual([
      [
        'Sell put',
        'closedEarly',
        'Stop: The buy-back cost reached 2 × the credit ($12.00 against a credit of $6.00 a share; net loss $6.00 a share)',
      ],
      [
        'Sell call',
        'closedEarly',
        'Stop: The buy-back cost reached 2 × the credit ($12.00 against a credit of $6.00 a share; net loss $6.00 a share)',
      ],
    ]);
    expect(report.sales[0]?.closedOn).toBe(day(9));
  });

  it('without permission no set is sold: its legs have no limit to their loss', async () => {
    const { report } = await run(
      straddle(false),
      underlying(25, () => 100),
      [P100, C100],
      bars,
      day(5),
    );
    expect(report.sales).toEqual([]);
    expect(report.decisions[0]?.why.join(' ')).toMatch(/no limit to their loss/);
  });
});

describe('E1 readings (N703): the values the engine decided on, recorded as read', () => {
  const P100 = contract(E1, 'put', 100);
  const P95 = contract(E1, 'put', 95);
  const spread = (
    block: Partial<NonNullable<StrategyDefinition['process']>['blocks'][number]> = {},
    shortRule: OptionLeg['strikeRule'] = { type: 'atm' },
  ) =>
    oneBlock(
      [
        leg('short', 'Sell put', 'sell_short', spec('put', shortRule)),
        leg('long', 'Buy put', 'buy', spec('put', { type: 'moneynessPct', pct: 5 })),
      ],
      {
        on: { expired: { kind: 'end' }, closedEarly: { kind: 'end' }, assigned: { kind: 'end' } },
        ...block,
      },
    );

  const target = () =>
    run(
      spread({ exits: [{ kind: 'optionTarget', id: 't', pct: '50' }] }),
      underlying(25, () => 100),
      [P100, P95],
      {
        [P100.symbol]: contractBars(0, 24, (i) => (i < 8 ? 3 : 1.2)),
        [P95.symbol]: contractBars(0, 24, (i) => (i < 8 ? 1 : 0.3)),
      },
      day(20),
    );

  it("records the decision: underlying close, each leg's close and calendar DTE, the reserve", async () => {
    const { report, result } = await target();
    expect(report.readings?.entries).toEqual([
      {
        cycle: 1,
        blockId: 'short',
        decidedOn: day(0),
        underlyingClose: '100',
        count: 1,
        reserveEach: '500',
        legs: [
          { legId: 'short', symbol: P100.symbol, side: 'sold', dte: 35, close: '3', delta: null },
          { legId: 'long', symbol: P95.symbol, side: 'bought', dte: 35, close: '1', delta: null },
        ],
      },
    ]);
    // The cycle number is the one its fills carry.
    expect(new Set(result.fills.map((f) => f.cycle))).toEqual(new Set([1]));
  });

  it('records one exit check a session while held, and the check that fired the target', async () => {
    const { report } = await target();
    const checks = report.readings?.checks ?? [];
    // Filled at day 1's open, checked on days 1 to 8's closes, closed at day 9's open.
    expect(checks.map((c) => c.on)).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map(day));
    expect(checks.at(0)).toMatchObject({
      cycle: 1,
      underlyingClose: '100',
      dte: 32,
      side: 'sell',
      openPrice: '2',
      priceNow: '2',
      shortDistancePct: '0',
      fired: null,
    });
    // 2 − 0.90 = 1.10 kept of a 2 credit: 55%, at or above the 50% target.
    expect(checks.at(-1)).toMatchObject({
      priceNow: '0.9',
      legs: [
        { symbol: P100.symbol, close: '1.2' },
        { symbol: P95.symbol, close: '0.3' },
      ],
      fired: 'optionTarget',
    });
    expect(checks.filter((c) => c.fired !== null)).toHaveLength(1);
  });

  it('records the 2% rule as the check that fired the session before expiry', async () => {
    const { report } = await run(
      spread(),
      underlying(25, (i) => (i === 0 ? 100 : i < 23 ? 110 : 101)),
      [P100, P95],
      {
        [P100.symbol]: contractBars(0, 24, () => 3),
        [P95.symbol]: contractBars(0, 24, () => 1),
      },
      day(24),
    );
    const checks = report.readings?.checks ?? [];
    expect(checks.at(-1)).toMatchObject({
      on: day(23),
      shortDistancePct: '0.99',
      fired: 'proximity',
    });
    expect(checks.at(0)?.shortDistancePct).toBe('9.09');
    // The closest approach is the smallest distance read while held.
    expect(Math.min(...checks.map((c) => Number(c.shortDistancePct)))).toBe(0.99);
  });

  it('signs the short strike distance: negative once the short put is in the money', async () => {
    const { report } = await run(
      spread(),
      underlying(25, (i) => (i < 11 ? 100 : 90)),
      [P100, P95],
      {
        [P100.symbol]: contractBars(0, 24, (i) => (i < 11 ? 3 : 10)),
        [P95.symbol]: contractBars(0, 24, (i) => (i < 11 ? 1 : 5)),
      },
      day(24),
    );
    const checks = report.readings?.checks ?? [];
    // (90 − 100) / 90: 11.11% in the money, the closest approach.
    expect(checks.at(-1)?.shortDistancePct).toBe('-11.11');
    expect(Math.min(...checks.map((c) => Number(c.shortDistancePct)))).toBe(-11.11);
    // N705: the close the expiry-day buy-back read, once for the cycle.
    expect(report.readings?.expiries).toEqual([{ cycle: 1, on: E1, underlyingClose: '90' }]);
  });

  it('records the delta the delta rule picked a leg at', async () => {
    const P90 = contract(E1, 'put', 90);
    const { report } = await run(
      spread({}, { type: 'delta', delta: 0.5 }),
      underlying(25, () => 100),
      [P100, P95, P90],
      {
        [P100.symbol]: contractBars(0, 24, () => 3),
        [P95.symbol]: contractBars(0, 24, () => 1),
        [P90.symbol]: contractBars(0, 24, () => 0.4),
      },
      day(3),
    );
    const short = report.readings?.entries[0]?.legs[0];
    expect(short?.side).toBe('sold');
    expect(typeof short?.delta).toBe('number');
    const picked = [P100, P95, P90].find((c) => c.symbol === short?.symbol);
    expect(picked).toBeDefined();
    expect(short?.delta).toBeCloseTo(
      appDelta({
        right: 'put',
        strike: picked!.strike,
        expiry: E1,
        decisionDate: day(0),
        price: new Decimal(short!.close!),
        underlyingPrice: new Decimal(100),
      }) ?? NaN,
      10,
    );
    // The long leg's rule is moneyness: no delta was read.
    expect(report.readings?.entries[0]?.legs[1]?.delta).toBeNull();
  });
});

describe('the missing exits (N714 delta touch, N715 expiry-day close; brief v0.1 §6)', () => {
  // A short strangle on DEMO-A at 100: the 95 put and the 105 call sold as one set.
  const P95 = contract(E1, 'put', 95);
  const C105 = contract(E1, 'call', 105);
  const strangle = (
    exits: NonNullable<NonNullable<StrategyDefinition['process']>['blocks'][number]['exits']>,
  ) =>
    oneBlock(
      [
        leg('sp', 'Sell put', 'sell_short', spec('put', { type: 'moneynessPct', pct: 5 })),
        leg('sc', 'Sell call', 'sell_short', spec('call', { type: 'moneynessPct', pct: 5 })),
      ],
      {
        allowUndefinedRisk: true,
        exits,
        on: { expired: { kind: 'end' }, closedEarly: { kind: 'end' }, assigned: { kind: 'end' } },
      },
    );
  // Days 0–7 at 100 (put 0.50 → delta −0.16); day 8 at 94 (put 3 → delta −0.53).
  const fall = (i: number): number => (i >= 8 ? 94 : 100);
  const putBars = (skip?: number) =>
    contractBars(0, 24, (i) => (i === skip ? undefined : i >= 8 ? 3 : 0.5));
  const callBars = contractBars(0, 24, (i) => (i >= 8 ? 0.1 : 0.5));
  const go = (def: StrategyDefinition, put = putBars(), price = fall) =>
    run(
      def,
      underlying(25, price),
      [P95, C105],
      { [P95.symbol]: put, [C105.symbol]: callBars },
      day(24),
      { initialCapital: '5000' },
    );
  const delta = (scope?: 'set' | 'leg') => ({
    kind: 'optionDelta' as const,
    id: 'd',
    delta: '0.5',
    ...(scope ? { scope } : {}),
  });

  it('A1: a sold put whose closing delta reaches 0.50 closes the whole set, named with its delta', async () => {
    const { report, result } = await go(strangle([delta()]));
    const why = report.sales.map((s) => [s.legLabel, s.outcome, s.closedOn]);
    expect(why).toEqual([
      ['Sell put', 'closedEarly', day(9)],
      ['Sell call', 'closedEarly', day(9)],
    ]);
    expect(report.sales[0]?.closeWhy).toMatch(
      /^Delta exit at 0\.5: delta −0\.53 \(app\) on the DEMO-A 95 put, expiring Fri Apr 5$/,
    );
    const fired = report.readings?.checks.filter((c) => c.fired !== null) ?? [];
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ on: day(8), fired: 'optionDelta' });
    expect(fired[0]?.deltas?.map((d) => [d.symbol, d.source])).toEqual([
      [P95.symbol, 'app'],
      [C105.symbol, 'app'],
    ]);
    expect(Number(fired[0]?.deltas?.[0]?.delta)).toBeCloseTo(-0.5327, 3);
    expect(result.assumptions.some((a) => a.startsWith('The delta exit is judged'))).toBe(true);
  });

  it('A1: scoped to the touched leg, only the put closes; the call rides to its expiry close', async () => {
    const { report } = await go(strangle([delta('leg')]));
    expect(report.sales.map((s) => [s.legLabel, s.outcome, s.closedOn])).toEqual([
      ['Sell put', 'closedEarly', day(9)],
      ['Sell call', 'expired', E1],
    ]);
    // The call kept being checked on its own after the put closed.
    const after = report.readings?.checks.filter((c) => c.on > day(9)) ?? [];
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((c) => c.legs.length === 1 && c.legs[0]?.symbol === C105.symbol)).toBe(true);
  });

  it('A2: a day the put did not trade has no delta: no exit, and the check says why', async () => {
    const { report } = await go(strangle([delta()]), putBars(8));
    const d8 = report.readings?.checks.find((c) => c.on === day(8));
    expect(d8?.fired).toBeNull();
    expect(d8?.deltas?.[0]).toEqual({
      symbol: P95.symbol,
      delta: null,
      source: null,
      missing: 'no trade that day',
    });
    // The next close reads it again and fires; the close fills at the following open.
    expect(report.sales[0]?.closedOn).toBe(day(10));
  });

  it('A3: a threshold never reached leaves the cycle to its normal end', async () => {
    const { report } = await go(strangle([{ ...delta(), delta: '0.6' }]));
    expect(report.sales.map((s) => [s.outcome, s.closedOn])).toEqual([
      ['expired', E1],
      ['expired', E1],
    ]);
    // The 2% rule the session before expiry still applies; the delta exit never fired.
    expect(report.readings?.checks.some((c) => c.fired === 'optionDelta')).toBe(false);
  });

  it('I1: with the 2× stop and the delta exit both firing, the stop alone is the reason', async () => {
    // Credit 0.50 + 0.50 = 1.00; day 8 costs 3.00 + 0.10 = 3.10 to buy back, past 2×.
    const { report } = await go(
      strangle([{ kind: 'optionStop', id: 's', multiple: '2' }, delta()]),
    );
    const fired = report.readings?.checks.filter((c) => c.fired !== null) ?? [];
    expect(fired.map((c) => c.fired)).toEqual(['optionStop']);
    expect(new Set(report.sales.map((s) => s.closeWhy?.slice(0, 5)))).toEqual(new Set(['Stop:']));
  });

  const pin = (bufferPct = '0') => ({
    kind: 'optionPin' as const,
    id: 'p',
    time: '15:00',
    bufferPct,
  });
  // Flat at 100 until expiry day, when the price closes at `last`.
  const toExpiry = (last: number) => (i: number) => (i === 24 ? last : 100);

  it('B1/B3: in the money at the expiry-day close, the put is bought back there; the call expires', async () => {
    const { report, result } = await go(
      strangle([pin()]),
      contractBars(0, 24, (i) => (i === 24 ? 1.2 : 0.5)),
      toExpiry(93.8),
    );
    expect(
      report.sales.map((s) => [s.legLabel, s.outcome, s.closedOn, s.closePrice, s.closeWhy]),
    ).toEqual([
      ['Sell put', 'expired', E1, '1.2', 'Expiry-day close: in the money at the close'],
      ['Sell call', 'expired', E1, '0', 'Expired worthless'],
    ]);
    expect(result.assumptions.some((a) => a.startsWith('The expiry-day close of sold legs'))).toBe(
      true,
    );
  });

  it('B2: within the buffer but out of the money closes too; outside it does not', async () => {
    // 95.5 is 0.53% above the 95 strike.
    const within = await go(
      strangle([pin('1')]),
      contractBars(0, 24, (i) => (i === 24 ? 0.05 : 0.5)),
      toExpiry(95.5),
    );
    expect(within.report.sales[0]).toMatchObject({
      outcome: 'expired',
      closePrice: '0.05',
      closeWhy: 'Expiry-day close: 0.53% from its strike at the close',
    });
    const outside = await go(
      strangle([pin('0.2')]),
      contractBars(0, 24, (i) => (i === 24 ? 0.05 : 0.5)),
      toExpiry(95.5),
    );
    expect(outside.report.sales[0]).toMatchObject({
      closePrice: '0',
      closeWhy: 'Expired worthless',
    });
  });

  it('B1: a single sold put in the money at the expiry-day close is bought back, not assigned', async () => {
    const def = oneBlock(
      [leg('sp', 'Sell put', 'sell_short', spec('put', { type: 'moneynessPct', pct: 5 }))],
      {
        exits: [pin()],
        on: { expired: { kind: 'end' }, closedEarly: { kind: 'end' }, assigned: { kind: 'end' } },
      },
    );
    const { report } = await run(
      def,
      underlying(25, toExpiry(93.8)),
      [P95],
      { [P95.symbol]: contractBars(0, 24, (i) => (i === 24 ? 1.2 : 0.5)) },
      day(24),
      { initialCapital: '20000' },
    );
    expect(report.sales[0]).toMatchObject({ outcome: 'expired', closePrice: '1.2' });
    expect(report.shareTrades ?? []).toEqual([]);
  });

  it('R1: a strangle with only the 3× stop reads no delta and keeps its assumptions', async () => {
    const { report, result } = await go(strangle([{ kind: 'optionStop', id: 's', multiple: '3' }]));
    expect(report.readings?.checks.some((c) => 'deltas' in c)).toBe(false);
    expect(result.assumptions.some((a) => /delta exit|expiry-day close of sold legs/.test(a))).toBe(
      false,
    );
    expect(result.assumptions).toContain(
      'On expiry day a sold set is never assigned or settled: the engine buys each leg back at its contract’s closing trade plus the options slippage (5%), or at its value on the underlying’s close when the contract did not trade that day',
    );
  });
});

describe('Wait for Entry conditions (N734)', () => {
  const VIX = '00000000-0000-4000-8000-0000000000f1';
  const instruments = new Map([
    ...INSTRUMENTS,
    [VIX, { symbol: 'VIX', assetClass: INDEX_ASSET_CLASS, lotSize: '1' }],
  ]);
  const price = (i: number) => (i <= 24 ? 101 : i <= 32 ? 90 : 101);
  /** The underlying (split only, for strikes) and its close as conditions read it, plus a VIX. */
  function market(vix: (i: number) => number): LoadedData {
    const data = underlying(60, price);
    data.series.set(
      seriesKey({
        instrumentId: A,
        interval: '1d',
        adjustment: 'split_and_dividend',
        session: 'regular',
      }),
      Array.from({ length: 60 }, (_, i) => bar(day(i), price(i))),
    );
    // An index's daily bar is stamped after the stocks' close, as the VIX's is.
    data.series.set(
      seriesKey({
        instrumentId: VIX,
        interval: '1d',
        adjustment: 'split_and_dividend',
        session: 'regular',
      }),
      Array.from({ length: 60 }, (_, i) => {
        const b = bar(day(i), vix(i));
        return { ...b, end: new Date(Date.parse(b.end) + 15 * 60_000).toISOString() };
      }),
    );
    return data;
  }
  const strikes = [90, 100, 110];
  const list = [E1, E2].flatMap((e) => strikes.map((k) => contract(e, 'put', k)));
  const allBars = Object.fromEntries(list.map((c) => [c.symbol, contractBars(0, 59, () => 2)]));
  const cond = (left: Expr, operator: Comparison['operator'], value: string): Comparison => ({
    kind: 'comparison',
    id: `cmp-${left.id}`,
    left,
    operator,
    right: { kind: 'constant', id: `k-${left.id}`, value },
  });
  const closeOf = (instrumentId: string): MarketExpr => ({
    kind: 'market',
    id: `m-${instrumentId}`,
    instrumentId,
    field: 'close',
    interval: '1d',
    adjustment: 'split_and_dividend',
    session: 'regular',
    offset: 0,
  });
  function strategy(target: 'repeat' | 'awaitEntry', children: Comparison[]): StrategyDefinition {
    const def = oneBlock([leg('put', 'Sell put', 'sell_short', spec('put', { type: 'atm' }))], {
      on: { expired: { kind: target }, assigned: { kind: 'end' }, closedEarly: { kind: target } },
    });
    def.entry.condition = { kind: 'group', id: 'g', op: 'and', negate: false, children };
    def.entry.trigger = { mode: 'while_true', cooldownBars: 0, confirmationBars: 0 };
    return def;
  }
  async function go(def: StrategyDefinition, vix: (i: number) => number = () => 20) {
    const bars = new Map<string, Bar[]>();
    return simulateProcess({
      definition: def,
      instruments,
      inputs: inputs(FROM, day(59), { slippageBps: '0', interval: '1d' }),
      data: market(vix),
      contracts: new Map([[A, list]]),
      bars,
      loadBars: async (symbols) => {
        for (const s of symbols) bars.set(s, allBars[s] ?? []);
      },
      slippagePct: '0',
    });
  }

  it('matches Repeat when the conditions always hold', async () => {
    const always = [cond(closeOf(A), 'gte', '0'), cond(closeOf(VIX), 'lte', '1000')];
    const repeat = await go(strategy('repeat', always));
    const wait = await go(strategy('awaitEntry', always));
    expect(repeat.process?.sales.length).toBeGreaterThan(1);
    expect(wait.fills).toEqual(repeat.fills);
    expect(wait.equity).toEqual(repeat.equity);
    expect(wait.process?.sales).toEqual(repeat.process?.sales);
  });

  it('sells nothing new while the conditions fail, and starts again once they hold', async () => {
    const def = strategy('awaitEntry', [
      cond(closeOf(A), 'gte', '95'),
      cond(closeOf(VIX), 'lte', '30'),
    ]);
    // E1 expires on day 24 with the VIX over 30 until day 34; DEMO-A is under 95 on days 25 to
    // 32. The run starts again on day 35's check and sells at day 36's open.
    const result = await go(def, (i) => (i >= 24 && i <= 34 ? 45 : 20));
    const sales = result.process?.sales ?? [];
    expect(sales.map((s) => s.openedOn)).toEqual([day(1), day(36)]);
    // Each check while waiting is recorded, with what every condition read.
    const bars = result.conditions?.entry.bars ?? [];
    const on = (i: number) => bars.find((b) => b.time === regularSession(day(i))?.close);
    expect(on(25)?.truth).toBe(false);
    expect(on(25)?.checks.find((c) => c.id === `cmp-m-${A}`)).toMatchObject({
      truth: false,
      left: '90',
      right: '95',
    });
    // The index's bar of the same day is read (stamped 16:15, read after the close).
    expect(on(34)?.checks.find((c) => c.id === `cmp-m-${VIX}`)).toMatchObject({
      truth: false,
      left: '45',
    });
    expect(on(35)).toMatchObject({ truth: true, outcome: 'fired', cycle: 2 });
    expect(on(0)).toMatchObject({ truth: true, outcome: 'fired', cycle: 1 });
    // Held days are not checked.
    expect(on(10)).toBeUndefined();
    const why = result.process?.decisions.find((d) => d.on === day(26))?.why ?? [];
    expect(why).toContain('Entry check: DEMO-A close ≥ 95: 90 vs 95, false');
    expect(why.at(-1)).toBe('Entry conditions not met, so the run keeps waiting');
    expect(result.process?.moves.find((m) => m.on === day(24))?.text).toBe(
      'The put expires worthless at Block 1 (Sell put), so the run waits for the Entry conditions, then starts again at Block 1 (Sell put).',
    );
  });

  it('honours the Entry cooldown between starts', async () => {
    const def = strategy('awaitEntry', [cond(closeOf(A), 'gte', '0')]);
    def.entry.trigger = { mode: 'while_true', cooldownBars: 3, confirmationBars: 0 };
    const result = await go(def);
    const fired = (result.conditions?.entry.bars ?? []).filter((b) => b.outcome === 'fired');
    expect(fired.length).toBeGreaterThan(1);
    // The cooldown counts decisions since it fired, held days included: E1's expiry day starts again.
    expect(fired[1]?.time).toBe(regularSession(day(24))?.close);
  });
});

describe('option fill sanity (N786, spec Dec 18 P2-7)', () => {
  const C102 = contract(E1, 'call', 102);
  const P110 = contract(E1, 'put', 110);
  const sellCall = leg(
    'c',
    'Sell call',
    'sell_short',
    spec('call', { type: 'moneynessPct', pct: 2 }),
  );
  const sellPut = leg(
    'p',
    'Sell put',
    'sell_short',
    spec('put', { type: 'moneynessPct', pct: -10 }),
  );

  it('flags an impossible call credit and moves it to what the call can be worth', async () => {
    // A call credit spread on a bad print: the 102 call "trades" at 150 with the stock at 100.
    const C105 = contract(E1, 'call', 105);
    const buyCall = leg('b', 'Buy call', 'buy', spec('call', { type: 'moneynessPct', pct: 5 }));
    const { result, report } = await run(
      oneBlock([sellCall, buyCall], {
        on: { expired: { kind: 'end' }, assigned: { kind: 'end' }, closedEarly: { kind: 'end' } },
      }),
      underlying(25, () => 100),
      [C102, C105],
      {
        [C102.symbol]: contractBars(0, 24, () => 150),
        [C105.symbol]: contractBars(0, 24, () => 1),
      },
      day(24),
    );
    expect(report.sales.find((x) => x.symbol === C102.symbol)).toMatchObject({
      openPrice: '100',
    });
    const w = result.warnings.find((x) => x.code === 'option_fill_adjusted');
    // The sale at 150 and the buy-back at 150 before expiry: both moved to 100.
    expect(w).toMatchObject({ count: 2 });
    expect(w?.message).toContain('2 above what the contract can be worth');
  });

  it('moves a sold put filled below its intrinsic value up to it', async () => {
    // The 110 put with the stock at 100 is worth at least 10; a print of 3 cannot be.
    const { result, report } = await run(
      oneBlock([sellPut], { on: { expired: { kind: 'end' }, closedEarly: { kind: 'end' } } }),
      underlying(25, () => 100),
      [P110],
      { [P110.symbol]: contractBars(0, 24, () => 3) },
      day(24),
    );
    expect(report.sales[0]).toMatchObject({ symbol: P110.symbol, openPrice: '10' });
    expect(result.warnings.find((x) => x.code === 'option_fill_adjusted')?.message).toContain(
      '1 below intrinsic value',
    );
  });

  it('leaves possible fills alone and adds no warning', async () => {
    const { result } = await run(
      oneBlock([sellCall], { on: { expired: { kind: 'end' }, closedEarly: { kind: 'end' } } }),
      underlying(25, () => 100),
      [C102],
      { [C102.symbol]: contractBars(0, 24, () => 2) },
      day(24),
    );
    expect(result.warnings.some((x) => x.code === 'option_fill_adjusted')).toBe(false);
  });
});

describe('the minimum net credit guard (N805, ADR 0219)', () => {
  // A put credit spread on DEMO-A: sell the 100 put, buy the 95 put, one set.
  const P100 = contract(E1, 'put', 100);
  const P95 = contract(E1, 'put', 95);
  const ends = {
    on: { expired: { kind: 'end' }, closedEarly: { kind: 'end' }, assigned: { kind: 'end' } },
  } as const;
  const spread = (minCredit?: string) =>
    oneBlock(
      [
        leg('short', 'Sell put', 'sell_short', spec('put', { type: 'atm' })),
        leg('long', 'Buy put', 'buy', spec('put', { type: 'moneynessPct', pct: 5 })),
      ],
      { ...ends, ...(minCredit !== undefined ? { minCredit } : {}) },
    );
  // Decided on day 0's close; at day 1's open the sold put trades at 0.80 and the
  // bought one at 1.00: a $0.20 debit a share. From day 2 the set nets a $2.00 credit.
  const bars = {
    [P100.symbol]: contractBars(0, 24, (i) => (i === 1 ? [0.8, 3] : 3)),
    [P95.symbol]: contractBars(0, 24, () => 1),
  };
  const go = (minCredit?: string) =>
    run(
      spread(minCredit),
      underlying(25, () => 100),
      [P100, P95],
      bars,
      day(5),
    );

  it('unset: the set opens at the debit, as before, and the run says nothing of a guard', async () => {
    const { report, result } = await go();
    expect(report.sales.map((s) => [s.symbol, s.openedOn, s.openPrice])).toEqual([
      [P100.symbol, day(1), '0.8'],
      [P95.symbol, day(1), '1'],
    ]);
    expect(report.minCredit).toBeUndefined();
    expect(result.assumptions.some((a) => a.includes('minimum net credit'))).toBe(false);
  });

  it('$0.00: the debit morning is skipped with its net, and the block decides again that evening', async () => {
    const { report, result } = await go('0');
    expect(report.sales.map((s) => [s.symbol, s.openedOn, s.openPrice])).toEqual([
      [P100.symbol, day(2), '3'],
      [P95.symbol, day(2), '1'],
    ]);
    expect(report.minCredit).toEqual({
      skips: [{ on: day(1), blockId: 'short', net: '-20', minCredit: '0' }],
    });
    const skipped = report.decisions.find((d) => d.on === day(1));
    expect(skipped?.why).toContain(
      "Block 1 (Sell put + Buy put): nothing was opened: net a $20.00 debit a set at its fill prices; the block's minimum is a $0.00 credit: not met",
    );
    expect(result.assumptions.some((a) => a.includes('1 entry was refused on it'))).toBe(true);
  });

  it('a minimum the set clears changes nothing; one above it skips every morning', async () => {
    const met = await go('150');
    expect(met.report.sales.map((s) => s.openedOn)).toEqual([day(2), day(2)]);
    expect(met.report.minCredit?.skips.map((s) => s.on)).toEqual([day(1)]);
    const never = await go('250');
    expect(never.report.sales).toEqual([]);
    expect(never.report.minCredit?.skips.length).toBe(5);
  });

  it('a single sold put judges its own fill price against its minimum credit', async () => {
    const P = contract(E1, 'put', 100);
    const def = oneBlock([leg('short', 'Sell put', 'sell_short', spec('put', { type: 'atm' }))], {
      ...ends,
      minCredit: '250',
    });
    const { report } = await run(
      def,
      underlying(25, () => 100),
      [P],
      { [P.symbol]: contractBars(0, 24, (i) => (i === 1 ? [2, 3] : 3)) },
      day(5),
    );
    expect(report.sales.map((s) => [s.openedOn, s.openPrice])).toEqual([[day(2), '3']]);
    expect(report.minCredit?.skips).toEqual([
      { on: day(1), blockId: 'short', net: '200', minCredit: '250' },
    ]);
  });
});

describe('intraday exits on 1-minute bars (N928)', () => {
  // The long straddle above: both legs bought at day 1's open for 3 each; on
  // day 10 the call trades at 15 and the put at 0.50 from 10:00 New York.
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
  /** Day 10's minutes from 09:30: `before` until 10:00, then `after`; no trades where v is 0. */
  const minutesOf = (before: number, after: number, tradedFrom = 0): OptionMinuteBar[] => {
    const open = Date.parse(regularSession(day(10))!.open);
    return Array.from({ length: 390 }, (_, k) => {
      const p = k < 30 ? before : after;
      return {
        t: new Date(open + k * 60_000).toISOString(),
        o: p,
        h: p,
        l: p,
        c: p,
        v: k < 30 || k >= tradedFrom ? 5 : 0,
        vw: p,
      };
    });
  };
  const straddle = () =>
    oneBlock(
      [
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
  const at = (hhmm: string) => {
    const open = Date.parse(regularSession(day(10))!.open);
    const [h, m] = hhmm.split(':').map(Number) as [number, number];
    return new Date(open + ((h - 9) * 60 + m - 30) * 60_000).toISOString();
  };

  it('takes the target at the 10:05 check and fills both legs at the 10:05 trades, the same day', async () => {
    const { result, report } = await run(
      straddle(),
      underlying(20, price),
      [C, P, C2, P2],
      all,
      day(19),
      {},
      {
        [C.symbol]: minutesOf(3, 15),
        [P.symbol]: minutesOf(3, 0.5),
      },
    );
    expect(report.sales.slice(0, 2).map((s) => [s.closedOn, s.closePrice, s.outcome])).toEqual([
      [day(10), '15', 'closedEarly'],
      [day(10), '0.5', 'closedEarly'],
    ]);
    const exits = result.fills.filter((f) => f.phase === 'exit').slice(0, 2);
    expect(exits.map((f) => f.time)).toEqual([at('10:05'), at('10:05')]);
    expect(result.assumptions.some((a) => a.startsWith('Intraday (1-minute)'))).toBe(true);
  });

  it('waits for a trade: a leg that trades again only at 10:20 fills both legs then', async () => {
    const { result } = await run(
      straddle(),
      underlying(20, price),
      [C, P, C2, P2],
      all,
      day(19),
      {},
      {
        [C.symbol]: minutesOf(3, 15),
        // The put's 10:00 trade fires the check; its next trade is at 10:20.
        [P.symbol]: minutesOf(3, 0.5).map((b, k) =>
          k === 30 || k >= 50 ? b : { ...b, v: k < 30 ? 5 : 0 },
        ),
      },
    );
    const exits = result.fills.filter((f) => f.phase === 'exit').slice(0, 2);
    // Checks at 10:05 to 10:15 find no put trade before 10:20 within their 30 minutes: 10:05's
    // window already holds 10:20, so both legs fill at 10:20 from the 10:05 check.
    expect(exits.map((f) => f.time)).toEqual([at('10:05'), at('10:20')]);
  });

  it('keeps the daily timing, with a warning, for a contract that has no 1-minute bars', async () => {
    const { result, report } = await run(
      straddle(),
      underlying(20, price),
      [C, P, C2, P2],
      all,
      day(19),
      {},
      {
        [C.symbol]: minutesOf(3, 15),
      },
    );
    expect(report.sales.slice(0, 2).map((s) => [s.closedOn, s.closePrice])).toEqual([
      [day(11), '15'],
      [day(11), '0.5'],
    ]);
    // The put, and the next set's two legs when they are held.
    expect(result.warnings.find((w) => w.code === PROCESS_INTRADAY_DAILY_CODE)?.count).toBe(3);
  });

  it('gives the daily result when no 1-minute bars are passed', async () => {
    const { report } = await run(straddle(), underlying(20, price), [C, P, C2, P2], all, day(19));
    expect(report.sales[0]?.closedOn).toBe(day(11));
  });
});

describe('decisions at the schedule time on intraday runs (N928)', () => {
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
  /** 1-minute bars on day `d` at `p` from `fromMinute` after the open (traded only from `tradedFrom`). */
  const minutes = (d: number, p: number, fromMinute = 0, tradedFrom = 0): OptionMinuteBar[] => {
    const open = Date.parse(regularSession(day(d))!.open);
    return Array.from({ length: 390 - fromMinute }, (_, j) => {
      const k = j + fromMinute;
      return {
        t: new Date(open + k * 60_000).toISOString(),
        o: p,
        h: p,
        l: p,
        c: p,
        v: k >= tradedFrom ? 5 : 0,
        vw: p,
      };
    });
  };
  /** DEMO-A's 5-minute bars, days 0 to 19, at `price(i)`. */
  const fives: Bar[] = Array.from({ length: 20 }, (_, i) => {
    const open = Date.parse(regularSession(day(i))!.open);
    return Array.from({ length: 78 }, (_, k) => {
      const x = new Decimal(price(i));
      return {
        start: new Date(open + k * 300_000).toISOString(),
        end: new Date(open + (k + 1) * 300_000).toISOString(),
        open: x,
        high: x,
        low: x,
        close: x,
        volume: x,
      };
    });
  }).flat();
  const straddle = () =>
    oneBlock(
      [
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
  const at = (d: number, hhmm: string) => {
    const open = Date.parse(regularSession(day(d))!.open);
    const [h, m] = hhmm.split(':').map(Number) as [number, number];
    return new Date(open + ((h - 9) * 60 + m - 30) * 60_000).toISOString();
  };
  const day10 = (before: number, after: number) => [
    ...minutes(10, before, 0).slice(0, 30),
    ...minutes(10, after, 30),
  ];

  it('decides at 10:00 the day after the exit and fills at the 10:00 trades', async () => {
    const { result, report } = await run(
      straddle(),
      underlying(20, price),
      [C, P, C2, P2],
      all,
      day(19),
      {},
      {
        [C.symbol]: day10(3, 15),
        [P.symbol]: day10(3, 0.5),
        [C2.symbol]: minutes(11, 4.2),
        [P2.symbol]: minutes(11, 4.1),
      },
      fives,
    );
    // The target fires at 10:05 on day 10; day 11's 10:00 decision picks May's 115 strikes
    // on day 10's chain and the 115 price at 10:00, and they fill at 10:00's trades.
    expect(report.sales.slice(0, 2).map((s) => s.closedOn)).toEqual([day(10), day(10)]);
    expect(report.sales.slice(2, 4).map((s) => [s.symbol, s.openedOn, s.openPrice])).toEqual([
      [C2.symbol, day(11), '4.2'],
      [P2.symbol, day(11), '4.1'],
    ]);
    const entries = result.fills.filter((f) => f.phase === 'entry').slice(2, 4);
    expect(entries.map((f) => f.time)).toEqual([at(11, '10:00'), at(11, '10:00')]);
    expect(result.assumptions.some((a) => a.includes('schedule’s own time'))).toBe(true);
    expect(
      result.assumptions.some((a) => a.startsWith('Options process: each scheduled day')),
    ).toBe(false);
  });

  it('lapses an order with no trade within 30 minutes and decides again the next day', async () => {
    const { result, report } = await run(
      straddle(),
      underlying(20, price),
      [C, P, C2, P2],
      all,
      day(19),
      {},
      {
        [C.symbol]: day10(3, 15),
        [P.symbol]: day10(3, 0.5),
        // Day 11: the put first trades at 10:45, after the 30 minutes; day 12 trades at 10:00.
        [C2.symbol]: [...minutes(11, 4.2), ...minutes(12, 4.3)],
        [P2.symbol]: [...minutes(11, 4.1, 0, 75), ...minutes(12, 4.4)],
      },
      fives,
    );
    // A bought set's legs fill on their own (only a sold set fills as one order, O292):
    // the call fills on day 11; the put lapses and is topped up at day 12's 10:00.
    expect(report.sales.slice(2, 4).map((s) => [s.openedOn, s.openPrice])).toEqual([
      [day(11), '4.2'],
      [day(12), '4.4'],
    ]);
    expect(result.warnings.find((w) => w.code === 'process_order_lapsed')?.message).toMatch(
      /no trade within 30 minutes/,
    );
  });
});
