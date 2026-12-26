import { describe, expect, it } from 'vitest';
import {
  TOLERANCES,
  compareBacktestPair,
  driftNote,
  oneSideWithin,
  priceGate,
  sameFeature,
  sameProbability,
  samePrice,
  sameScore,
  sameVolume,
  tolerancesText,
  type PairTrade,
} from '.';

describe('T1 prices and volumes (N884)', () => {
  it('passes a price just inside the larger of $0.01 and 0.1%, stops one just outside', () => {
    expect(samePrice(5, 5.01)).toBe(true); // $0.01 floor
    expect(samePrice(5, 5.0101)).toBe(false);
    expect(samePrice(200, 200.2)).toBe(true); // 0.1% of 200.2
    expect(samePrice(200, 200.25)).toBe(false);
  });
  it('passes a volume within 1%, stops one beyond', () => {
    expect(sameVolume(1_000_000, 1_010_000)).toBe(true);
    expect(sameVolume(1_000_000, 1_010_200)).toBe(false);
  });
  it('allows two days a year held by one side only, not three', () => {
    expect(oneSideWithin(['2021-03-01', '2021-04-01', '2022-01-03'])).toBe(true);
    expect(oneSideWithin(['2021-03-01', '2021-04-01', '2021-05-03'])).toBe(false);
  });
  it('passes a check with 99.99% of bars the same and no stock over 5', () => {
    const g = priceGate(
      1_000_000,
      new Map([
        ['AAA', 5],
        ['BBB', 5],
      ]),
    );
    expect(g.passed).toBe(true);
    expect(g.line).toMatch(/^PASSES/);
  });
  it('stops when fewer than 99.99% of bars are the same', () => {
    const many = new Map(Array.from({ length: 30 }, (_, k) => [`S${k}`, 4] as const));
    expect(priceGate(1_000_000, many).passed).toBe(false); // 120 of 1,000,000 = 0.012%
  });
  it('stops a case like LLL: few bars overall, many in one stock', () => {
    // Friday's LLL fault: 2,354 bars of 9.2 million (0.03%) in one stock.
    const g = priceGate(9_200_000, new Map([['LLL', 2354]]));
    expect(g.sameShare).toBeGreaterThan(0.9997);
    expect(g.passed).toBe(false);
    expect(g.stocksOver).toEqual([{ symbol: 'LLL', bars: 2354 }]);
    // Six bars in one stock already stop, however large the comparison.
    expect(priceGate(9_200_000, new Map([['X', 6]])).passed).toBe(false);
  });
});

const trades = (n: number, shares = 10): PairTrade[] =>
  Array.from({ length: n }, (_, k) => ({
    symbol: 'SPY',
    entryDay: `2026-01-${String((k % 28) + 1).padStart(2, '0')}`,
    exitDay: `2026-02-${String((k % 28) + 1).padStart(2, '0')}`,
    shares: shares + k,
    entryPrice: 100,
    exitPrice: 101,
  }));

describe('T2 a back test run two ways (N884)', () => {
  it('passes a pair just inside and calls an equal pair exact', () => {
    const a = { finalEquity: 10_000, maxDrawdownPct: -10, trades: trades(100) };
    expect(compareBacktestPair(a, a)).toMatchObject({ passed: true, exact: true });
    const b = {
      finalEquity: 10_099,
      maxDrawdownPct: -10.99,
      trades: [...trades(98), ...trades(2, 999)],
    };
    expect(compareBacktestPair(a, b)).toMatchObject({
      passed: true,
      exact: false,
      trades: { differing: 2, allowed: 2 },
    });
    const c = { ...b, trades: [...trades(97), ...trades(3, 999)] };
    expect(compareBacktestPair(a, c)).toMatchObject({ passed: false, trades: { differing: 3 } });
  });
  it('counts a trade once per side and allows one trade always', () => {
    const a = { finalEquity: 5_000, maxDrawdownPct: 3, trades: trades(10) };
    const b = { finalEquity: 5_000, maxDrawdownPct: 3, trades: [...trades(9), ...trades(1, 500)] };
    const r = compareBacktestPair(a, b);
    // One trade changed shows on both sides and counts once; one is always allowed.
    expect(r).toMatchObject({ passed: true, trades: { differing: 1, allowed: 1 } });
    const two = { ...b, trades: [...trades(8), ...trades(2, 500)] };
    expect(compareBacktestPair(a, two).passed).toBe(false);
  });
  it('stops a pair just outside equity or drawdown', () => {
    const a = { finalEquity: 10_000, maxDrawdownPct: -10, trades: trades(50) };
    expect(compareBacktestPair(a, { ...a, finalEquity: 10_102 }).passed).toBe(false);
    expect(compareBacktestPair(a, { ...a, finalEquity: 10_100 }).passed).toBe(true);
    expect(compareBacktestPair(a, { ...a, maxDrawdownPct: -11.01 }).passed).toBe(false);
    expect(compareBacktestPair(a, { ...a, maxDrawdownPct: -11 }).passed).toBe(true);
  });
  it('counts fill prices within T1 as the same, and beyond it as a difference', () => {
    const a = { finalEquity: 1, maxDrawdownPct: 0, trades: trades(1) };
    const near = { ...a, trades: [{ ...trades(1)[0]!, entryPrice: 100.05 }] };
    const far = { ...a, trades: [{ ...trades(1)[0]!, entryPrice: 100.5 }] };
    expect(compareBacktestPair(a, near)).toMatchObject({ passed: true, exact: false });
    expect(compareBacktestPair(a, far).trades.differing).toBe(1);
  });
});

describe('T3 reruns (N884)', () => {
  it('passes a probability within 0.5 points on the same side of 50%', () => {
    expect(sameProbability(0.6, 0.605)).toBe(true);
    expect(sameProbability(0.6, 0.6051)).toBe(false);
    expect(sameProbability(0.498, 0.502)).toBe(false); // other side of 50%
  });
  it('passes a feature within 0.1% or 1e-6 near zero', () => {
    expect(sameFeature(1000, 1000.9)).toBe(true);
    expect(sameFeature(1000, 1001.1)).toBe(false);
    expect(sameFeature(0, 0.000001)).toBe(true);
    expect(sameFeature(0, 0.0000011)).toBe(false);
  });
  it('passes a model score within 0.005', () => {
    expect(sameScore(0.71, 0.715)).toBe(true);
    expect(sameScore(0.71, 0.7151)).toBe(false);
  });
});

describe('drift and the settings file', () => {
  it('notes a count above twice the average of the seven nights before', () => {
    expect(driftNote(21, [10, 10, 10, 10, 10, 10, 10])).toMatch(/^Drift/);
    expect(driftNote(20, [10, 10, 10, 10, 10, 10, 10])).toBeNull();
  });
  it('reads every number from one file and names them in reports', () => {
    expect(TOLERANCES.t1.barsOffPerStock).toBe(5);
    expect(tolerancesText('t1')).toContain('99.99%');
    expect(tolerancesText('t2')).toContain('1%');
    expect(tolerancesText('t3')).toContain('0.005');
    expect(TOLERANCES.exact).toHaveLength(4);
  });
});

describe('a back test record as a T2 side', () => {
  it('takes a trade per leg, days from the cycle times, and the headline figures', async () => {
    const { pairSideFrom } = await import('.');
    const side = pairSideFrom({
      id: 'r1',
      metrics: { finalEquity: '9661.6', maxDrawdownPct: '8.76' },
      cycles: {
        items: [
          {
            entryTime: '2026-06-23T18:45:00.000Z',
            exitTime: '2026-06-24T13:35:00.000Z',
            legs: [{ symbol: 'SPY', quantity: '13', entryPrice: '729.98', exitPrice: '732.26' }],
          },
        ],
      },
    });
    expect(side).toEqual({
      id: 'r1',
      finalEquity: 9661.6,
      maxDrawdownPct: 8.76,
      trades: [
        {
          symbol: 'SPY',
          entryDay: '2026-06-23',
          exitDay: '2026-06-24',
          shares: 13,
          entryPrice: 729.98,
          exitPrice: 732.26,
        },
      ],
    });
  });
});
