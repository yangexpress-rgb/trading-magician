import { tradingDays, regularSession } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import {
  clusteredT,
  compareWithMarket,
  marketHeadline,
  marketInWords,
  marketTrades,
  tunedCaution,
  type MarketBar,
  type MarketComparison,
  type MarketComparisonInput,
} from './against-market';
import type { BacktestFill, BacktestTrade } from './results';

const DAYS = tradingDays('2024-01-02', '2024-12-31');
const session = (i: number) => {
  const s = regularSession(DAYS[i] as string);
  if (!s) throw new Error('not a session');
  return s;
};
/** Daily bars whose open is `open(i)` and whose close is `close(i)`. */
const bars = (open: (i: number) => number, close = open): MarketBar[] =>
  DAYS.map((_, i) => ({
    start: session(i).open,
    end: session(i).close,
    open: open(i),
    close: close(i),
  }));

let cycle = 0;
/** A round trip bought (or sold short) at the open of day `a` and closed at the open of day `b`. */
function trip(
  symbol: string,
  a: number,
  b: number,
  returnPct: number,
  options: { short?: boolean; exitAtClose?: boolean } = {},
): { trade: BacktestTrade; fills: BacktestFill[] } {
  cycle += 1;
  const fill = (time: string, side: string, price: number) =>
    ({
      time,
      cycle,
      legId: 'l',
      legLabel: 'L1',
      phase: 'entry',
      instrumentId: symbol,
      symbol,
      side,
      quantity: '10',
      price: String(price),
      commission: '0',
      slippage: '0',
    }) as BacktestFill;
  const exit = 100 * (1 + (options.short ? -returnPct : returnPct) / 100);
  return {
    trade: {
      cycle,
      status: 'closed',
      entryTime: session(a).open,
      exitTime: session(b).open,
      legs: [],
      grossPnl: '0',
      costs: '0',
      netPnl: String(10 * returnPct),
      returnPct: String(returnPct),
    },
    fills: [
      fill(session(a).open, options.short ? 'sell_short' : 'buy', 100),
      fill(
        options.exitAtClose ? session(b).close : session(b).open,
        options.short ? 'buy_to_cover' : 'sell',
        exit,
      ),
    ],
  };
}

const run = (
  trips: ReturnType<typeof trip>[],
  spy: MarketBar[],
  over: Partial<MarketComparisonInput> = {},
): MarketComparison => {
  const c = compareWithMarket({
    trades: trips.map((t) => t.trade),
    fills: trips.flatMap((t) => t.fills),
    initialCapital: 10_000,
    slippageBps: 0,
    commissionPerShare: 0,
    commissionMin: 0,
    netReturnPct: 5,
    maxDrawdownPct: 3,
    averageExposurePct: 50,
    from: '2024-01-01',
    to: '2024-12-31',
    versionAt: '2025-01-01T00:00:00Z',
    options: false,
    nasdaq: false,
    bars: new Map([['SPY', spy]]),
    ...over,
  });
  if ('unavailable' in c) throw new Error(c.unavailable);
  return c;
};

describe('compareWithMarket (N883)', () => {
  it('sets each trade beside SPY from fill to fill, and its days beside all days', () => {
    // SPY gains 1 a day from 100 at the open, and closes half a point above its open.
    const spy = bars(
      (i) => 100 + i,
      (i) => 100.5 + i,
    );
    const c = run([trip('KO', 0, 10, 12), trip('PEP', 0, 9, 4, { exitAtClose: true })], spy);
    const f = c.perTrade?.[0]?.all;
    // 10% to the open of day 10; 9.5% to the close of day 9.
    expect(f?.averageReturnPct).toBe(8);
    expect(f?.against[0]).toMatchObject({
      benchmark: 'SPY',
      sameDaysPct: 9.75,
      differencePct: -1.75,
    });
    const n = DAYS.length;
    let opens = 0;
    for (let i = 0; i + 10 < n; i++) opens += (110 + i) / (100 + i) - 1;
    let closes = 0;
    for (let i = 0; i + 9 < n; i++) closes += (109.5 + i) / (100 + i) - 1;
    const all = ((opens / (n - 10) + closes / (n - 9)) / 2) * 100;
    expect(f?.against[0]?.allWindowsPct).toBeCloseTo(all, 3);
    expect(f?.against[0]?.timingPct).toBeCloseTo(9.75 - all, 3);
    expect(f).toMatchObject({ trades: 2, months: 1, tooFew: true });
    expect(f?.against[0]?.differenceT).toBeNull();
    expect(marketInWords(f!)).toContain('Too few trades for a t value (2 in 1 month)');
  });

  it('clusters t by entry month', () => {
    // Worked by hand: the mean is 2, month sums of the deviations are -2, 2 and 0.
    expect(clusteredT([1, 1, 3, 3, 2], ['a', 'a', 'b', 'b', 'c'])).toBeCloseTo(
      2 / (Math.sqrt((8 * 3) / 2) / 5),
      10,
    );
    expect(clusteredT([1, 2], ['a', 'a'])).toBeNull();
  });

  it('splits at the moment the version was saved and warns while most trades came before', () => {
    const trips = Array.from({ length: 24 }, (_, i) => trip('KO', i * 10, i * 10 + 5, 1 + (i % 3)));
    const cut = session(200).open;
    const c = run(
      trips,
      bars(() => 100),
      { versionAt: cut },
    );
    const part = c.perTrade?.[0];
    expect(part?.all.tooFew).toBe(false);
    expect(part?.all.against[0]?.differenceT).toBeGreaterThan(2);
    // A trade entered at that very moment counts as after.
    expect([part?.before?.trades, part?.after?.trades]).toEqual([20, 4]);
    expect(part?.after?.tooFew).toBe(true);
    expect(tunedCaution(c)).toContain('20 of 24 trades were entered before this version was saved');
    expect(
      tunedCaution(
        run(
          trips,
          bars(() => 100),
          { versionAt: session(0).open },
        ),
      ),
    ).toBeNull();
    expect(
      run(
        trips,
        bars(() => 100),
      ).perTrade?.[0]?.after,
    ).toBeNull();
  });

  it('leads with the fund itself for leveraged ETFs, and keeps bought and inverse apart', () => {
    const fund = (sign: number) => bars((i) => 100 + sign * i * 0.1);
    const c = run(
      [trip('TQQQ', 0, 10, 2), trip('SQQQ', 20, 30, -2)],
      bars(() => 100),
      {
        nasdaq: true,
        bars: new Map([
          ['SPY', bars(() => 100)],
          ['QQQ', bars((i) => 100 + i * 0.05)],
          ['TQQQ', fund(1)],
          ['SQQQ', fund(-1)],
        ]),
      },
    );
    expect(c.leveraged).toEqual(['SQQQ', 'TQQQ']);
    expect(c.perTrade?.map((p) => p.key)).toEqual(['all', 'long', 'inverse']);
    expect(c.perTrade?.[1]?.all.against.map((a) => a.benchmark)).toEqual(['own', 'SPY', 'QQQ']);
    expect(c.perTrade?.[1]?.all.against[0]).toMatchObject({ sameDaysPct: 1, differencePct: 1 });
    expect(marketInWords(c.perTrade![1]!.all)).toContain(
      'Holding the same ETF over the same days leaves +1.00% a trade',
    );
    // The list keeps to SPY whatever leads.
    expect(marketHeadline(c)?.differencePct).toBe(0);
  });

  it('counts the benchmark sold short beside a short sale', () => {
    const c = run(
      [trip('KO', 0, 10, 3, { short: true })],
      bars((i) => 100 + i),
    );
    expect(c.perTrade?.[0]?.all.against[0]).toMatchObject({ sameDaysPct: -10, differencePct: 13 });
  });

  it('gives the list no figure when the trades are in SPY itself', () => {
    const c = run(
      [trip('SPY', 0, 10, 10)],
      bars((i) => 100 + i),
    );
    expect(c.timingOnly).toEqual(['SPY']);
    expect(marketHeadline(c)).toBeNull();
  });

  it('counts the one symbol a strategy trades for timing only', () => {
    const ko = bars((i) => 100 + (i < 20 ? i : 20));
    const c = run(
      [trip('KO', 0, 10, 10)],
      bars(() => 100),
      {
        bars: new Map([
          ['SPY', bars(() => 100)],
          ['KO', ko],
        ]),
      },
    );
    expect(c.timingOnly).toEqual(['KO']);
    expect(c.perTrade?.[0]?.all.against.map((a) => a.benchmark)).toEqual(['SPY', 'own']);
    expect(c.perTrade?.[0]?.all.against[1]?.timingPct).toBeGreaterThan(5);
  });

  it('sets the window beside SPY bought and held, and held at the strategy’s exposure', () => {
    // Up 10% on the first day, then back down by 20% from there.
    const spy = bars(
      () => 100,
      (i) => (i === 0 ? 110 : 88),
    ).slice(0, 2);
    const c = run([], spy, { slippageBps: 100 });
    // 1% paid on the way in: 0.99 × 0.88.
    expect(c.window.spy).toEqual({ netReturnPct: -12.88, maxDrawdownPct: 20 });
    // Half of it: 0.995 × 1.05 × 0.90.
    expect(c.window.spyAtExposure).toEqual({
      exposurePct: 50,
      netReturnPct: -5.97,
      maxDrawdownPct: 10,
    });
    expect(c.window.line).toEqual([
      ['2024-01-02', 10890],
      ['2024-01-03', 8712],
    ]);
    expect(c.perTrade).toBeNull();
    expect(c.noPerTrade).toBe('no_trades');
  });

  it('gives an options strategy the window only', () => {
    const c = run(
      [trip('KO', 0, 10, 10)],
      bars(() => 100),
      { options: true },
    );
    expect(c.perTrade).toBeNull();
    expect(c.noPerTrade).toBe('options');
  });

  it('leaves out trades on days SPY has no bar for, and says when there are none at all', () => {
    const spy = bars(() => 100).filter((_, i) => i !== 10);
    const c = run([trip('KO', 0, 10, 1), trip('KO', 11, 12, 1)], spy);
    expect([c.leftOut, c.perTrade?.[0]?.all.trades]).toEqual([1, 1]);
    expect(() => run([], [])).toThrow('no SPY prices');
  });
});

describe('marketTrades', () => {
  it('reads a run without cycles as holdings, from none to none', () => {
    const { fills } = trip('QQQ', 0, 3, 5);
    const more = { ...(fills[0] as BacktestFill), time: session(1).open, cycle: 99, price: '110' };
    const open = { ...(fills[0] as BacktestFill), time: session(5).open };
    const got = marketTrades(
      [],
      [fills[0] as BacktestFill, more, { ...(fills[1] as BacktestFill), quantity: '20' }, open],
    );
    // 2,100 paid, 2,100 received; the last holding is still open and does not count.
    expect(got).toEqual([
      { symbol: 'QQQ', side: 'long', entry: session(0).open, exit: session(3).open, returnPct: 0 },
    ]);
  });
});

describe('the edge sheet (N982)', () => {
  // Two years, 2021 and 2022: SPY flat at 100, so a trade's difference is its own return.
  const days = tradingDays('2021-01-04', '2022-12-30');
  const at = (i: number) => regularSession(days[i] as string)!;
  const spy: MarketBar[] = days.map((_, i) => ({
    start: at(i).open,
    end: at(i).close,
    open: 100,
    close: 100,
  }));
  let n = 1_000;
  const leg = (a: number, b: number, returnPct: number) => {
    n += 1;
    const f = (time: string, side: string, price: number) =>
      ({
        time,
        cycle: n,
        legId: 'l',
        legLabel: 'L1',
        phase: 'entry',
        instrumentId: 'KO',
        symbol: 'KO',
        side,
        quantity: '10',
        price: String(price),
        commission: '0',
        slippage: '0',
      }) as BacktestFill;
    return {
      trade: {
        cycle: n,
        status: 'closed',
        entryTime: at(a).open,
        exitTime: at(b).open,
        legs: [],
        grossPnl: '0',
        costs: '0',
        netPnl: String(10 * returnPct),
        returnPct: String(returnPct),
      } as BacktestTrade,
      fills: [f(at(a).open, 'buy', 100), f(at(b).open, 'sell', 100 * (1 + returnPct / 100))],
    };
  };
  // 2021: eight trades of +1 and one of +10; 2022 (from index 260): three of −2 and one of +4.
  const trips = [
    ...Array.from({ length: 8 }, (_, k) => leg(k * 20, k * 20 + 5, 1)),
    leg(200, 205, 10),
    ...[0, 1, 2].map((k) => leg(260 + k * 20, 265 + k * 20, -2)),
    leg(340, 345, 4),
  ];
  const c = run(trips, spy, {
    from: '2021-01-01',
    to: '2022-12-31',
    netReturnPct: 12,
    maxDrawdownPct: 4,
  });

  it('gives each year its trades, average and difference', () => {
    expect(c.edge?.years).toEqual([
      { year: '2021', trades: 9, averageReturnPct: 2, differencePct: 2 },
      { year: '2022', trades: 4, averageReturnPct: -0.5, differencePct: -0.5 },
    ]);
  });

  it('says how much the five best trades carry, and return per point of drawdown', () => {
    // Best five: 10 + 4 + 1 + 1 + 1 = 17 of 8 + 10 − 6 + 4 = 16.
    expect(c.edge).toMatchObject({
      bestFivePct: 17,
      allTradesPct: 16,
      bestFiveSharePct: 106.3,
      returnPerDrawdown: 3,
      spyReturnPerDrawdown: null,
    });
  });

  it('keeps 2016–2021 as its own block', () => {
    expect(c.edge?.early).toMatchObject({ trades: 9, averageReturnPct: 2, tooFew: true });
  });

  it('gives no share when the trades sum to a loss', () => {
    const lost = run([leg(0, 5, -3), leg(30, 35, 1)], spy, {
      from: '2021-01-01',
      to: '2021-12-31',
    });
    expect(lost.edge?.bestFiveSharePct).toBeNull();
    expect(lost.edge?.allTradesPct).toBe(-2);
  });
});
