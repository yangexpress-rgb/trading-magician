import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import {
  bandAllWide,
  chainLiquidityWarning,
  netFloor,
  netFloorBasis,
  netFloorRule,
  setWidth,
  spreadPctOf,
  steppedExpiries,
  walkNet,
  walkCredit,
  soldLegFloor,
  OPTIONS_DEFAULTS,
  wingLegs,
  type ContractListEntry,
  type LiveChainExpiry,
  type LiveChainStrike,
  type LiveChainView,
} from '.';
import { decisionStates, type RejectionRow } from '../execution/rejections';
import { budgetRetryAt, BUDGET_RETRY_SEC } from '../strategy/wheel';

/**
 * The liquidity-aware entry path (design note v0.2, ADR 0145; N506 to N512):
 * the pure rules behind §4's acceptance checks. The worker suite plays the
 * same checks through passes against the fake broker.
 */

describe('single sold option walk to its floor (Yong, Dec 7, N648)', () => {
  const at = (from: string, floor: string) => (step: number) =>
    walkCredit({ from, floor, step, steps: 4 }).toFixed(2);

  it('static quote, bid B under mid M: four equal steps from M to B, the last one B', () => {
    // S00101 XLF 56P, Dec 7: 0.87 / 1.08, sent at $0.98.
    expect([1, 2, 3, 4].map(at('0.98', '0.87'))).toEqual(['0.95', '0.93', '0.90', '0.87']);
    // S00108 XLE 63.5P, Dec 7: 1.86 / 2.26, sent at $2.06.
    expect([1, 2, 3, 4].map(at('2.06', '1.86'))).toEqual(['2.01', '1.96', '1.91', '1.86']);
  });

  it('never goes under the floor: past the last step, or sent at or under it', () => {
    expect(at('0.98', '0.87')(5)).toBe('0.87');
    expect(at('0.87', '0.87')(1)).toBe('0.87');
    expect(at('0.85', '0.87')(1)).toBe('0.87');
    for (let step = 1; step <= 6; step++)
      expect(Number(at('1.03', '1.00')(step))).toBeGreaterThanOrEqual(1);
  });

  it('the floor is the minimum credit, dollars a contract, when set; else the bid', () => {
    expect(soldLegFloor({ minCredit: '90', bid: '0.87' })).toEqual({
      floor: new Decimal('0.9'),
      basis: 'min_credit',
    });
    // Never stepped through, even with the bid lower; a part cent rounds up.
    expect(soldLegFloor({ minCredit: '90.5', bid: '0.87' }).floor.toFixed(2)).toBe('0.91');
    expect(soldLegFloor({ bid: '0.87' })).toEqual({ floor: new Decimal('0.87'), basis: 'bid' });
  });
});

describe('sold-set walk to the floor (fill-mechanics note, Dec 4, N574)', () => {
  it('steps in four equal parts from the mid to the floor, never through it', () => {
    // S00102's Dec 4 12:00 condor: sent at a $2.36 credit, floor $2.00.
    const at = (step: number) => walkNet({ from: '-2.36', floor: '2', step, steps: 4 }).toFixed(2);
    expect([1, 2, 3, 4].map(at)).toEqual(['-2.27', '-2.18', '-2.09', '-2.00']);
    expect(at(5)).toBe('-2.00');
    expect(OPTIONS_DEFAULTS.setWalk).toEqual({ steps: 4, stepSec: 90, floorSec: 120 });
  });

  it('a set sent at its floor stays there, and rounding never goes under it', () => {
    expect(walkNet({ from: '-2', floor: '2', step: 1, steps: 4 }).toFixed(2)).toBe('-2.00');
    expect(walkNet({ from: '-1.03', floor: '1', step: 3, steps: 4 }).toFixed(2)).toBe('-1.01');
  });
});

describe('net floor by set structure (note v0.1 Dec 4, N569)', () => {
  // S00102's Dec 4 condor: put spread 685/665 (20 wide), call spread 765/772 (7 wide).
  const condor = [
    { right: 'put' as const, strike: '685', sign: -1 as const },
    { right: 'put' as const, strike: '665', sign: 1 as const },
    { right: 'call' as const, strike: '765', sign: -1 as const },
    { right: 'call' as const, strike: '772', sign: 1 as const },
  ];

  it('a multi-spread set floors at 10% of its widest constituent width', () => {
    const rule = netFloorRule(condor)!;
    expect([rule.floor.toString(), rule.width.toString(), rule.pct, rule.spreads]).toEqual([
      '2',
      '20',
      10,
      2,
    ]);
    expect(netFloorBasis(rule)).toBe(
      'the larger of $0.10 and 10.00% of its widest spread $20.00 width',
    );
    // $2.39 to $2.43 clear it; $1.50 does not.
    expect(new Decimal('2.39').gte(rule.floor)).toBe(true);
    expect(new Decimal('1.50').lt(rule.floor)).toBe(true);
  });

  it('a single spread keeps 20%, and the $0.10 minimum holds for both', () => {
    const single = [
      { right: 'put' as const, strike: '100', sign: -1 as const },
      { right: 'put' as const, strike: '95', sign: 1 as const },
    ];
    const rule = netFloorRule(single)!;
    expect([rule.floor.toString(), rule.pct]).toEqual(['1', 20]);
    expect(netFloorBasis(rule)).toBe('the larger of $0.10 and 20.00% of its $5.00 width');
    const narrow = netFloorRule([
      { right: 'put', strike: '100', sign: -1 },
      { right: 'put', strike: '99.5', sign: 1 },
      { right: 'call', strike: '101', sign: -1 },
      { right: 'call', strike: '101.5', sign: 1 },
    ])!;
    expect(narrow.floor.toString()).toBe('0.1');
  });
});

describe('P1 net floor (N507, check 2)', () => {
  // S00085's EEM put credit spread: sell the 59 put, buy the 57 put.
  const spread = [
    { right: 'put' as const, strike: '59', sign: -1 as const },
    { right: 'put' as const, strike: '57', sign: 1 as const },
  ];

  it('marks the bought leg further out of the money as the wing', () => {
    expect(wingLegs(spread)).toEqual([false, true]);
    // A bought put nearer the money is a debit spread's own leg, not a wing.
    expect(
      wingLegs([
        { right: 'put', strike: '59', sign: 1 },
        { right: 'put', strike: '57', sign: -1 },
      ]),
    ).toEqual([false, false]);
  });

  it('floors a $2 wide spread at a $0.40 credit, and a narrow one at $0.10', () => {
    expect(setWidth(spread)?.toString()).toBe('2');
    expect(netFloor(spread)?.toString()).toBe('0.4');
    expect(
      netFloor([
        { right: 'call', strike: '100', sign: -1 },
        { right: 'call', strike: '100.5', sign: 1 },
      ])?.toString(),
    ).toBe('0.1');
  });

  it('gives an iron condor the floor of its wider side (10% of it since N569)', () => {
    const condor = [
      { right: 'put' as const, strike: '95', sign: -1 as const },
      { right: 'put' as const, strike: '90', sign: 1 as const },
      { right: 'call' as const, strike: '105', sign: -1 as const },
      { right: 'call' as const, strike: '108', sign: 1 as const },
    ];
    expect(setWidth(condor)?.toString()).toBe('5');
    expect(netFloor(condor)?.toString()).toBe('0.5');
  });

  it('sets no floor on a set without a wing (a straddle)', () => {
    expect(
      netFloor([
        { right: 'put', strike: '50', sign: -1 },
        { right: 'call', strike: '50', sign: -1 },
      ]),
    ).toBeUndefined();
  });
});

const contract = (expiry: string, strike: string, right: 'put' | 'call' = 'put') =>
  ({
    symbol: `EFA${expiry.slice(2, 4)}${expiry.slice(5, 7)}${expiry.slice(8, 10)}${right === 'put' ? 'P' : 'C'}${String(Number(strike) * 1000).padStart(8, '0')}`,
    expiry,
    right,
    strike,
    multiplier: '100',
    standard: true,
  }) satisfies ContractListEntry;

describe('P2 expiry step (N509, check 4)', () => {
  const spec = { right: 'put' as const, expiryRule: { targetDte: 30, minDte: 21 } };
  const today = '2026-12-02';
  const list = [
    '2027-01-02', // target, 31 days
    '2027-01-09', // 38 days
    '2027-01-15', // the January monthly, 44 days
    '2027-01-23', // 52 days: past target + 21
  ].flatMap((e) => [contract(e, '90'), contract(e, '91')]);

  it('steps to the January monthly first, then the nearest, at most two, inside target + 21', () => {
    expect(steppedExpiries(spec, list, today, '2027-01-02')).toEqual([
      { expiry: '2027-01-15', dte: 44, monthly: true },
      { expiry: '2027-01-09', dte: 38, monthly: false },
    ]);
  });

  it('never steps under the minimum DTE or to an earlier expiry', () => {
    const early = [contract('2026-12-18', '90'), contract('2026-12-22', '90')];
    expect(steppedExpiries(spec, early, today, '2026-12-18')).toEqual([]);
    // From the monthly, the only later expiry (52 days) is past target + 21.
    expect(steppedExpiries(spec, list, today, '2027-01-15')).toEqual([]);
  });
});

describe('P3 structural read (N510, check 5)', () => {
  const now = new Date('2026-12-02T15:30:05Z');
  const at = '2026-12-02T15:30:00Z';
  const picked = contract('2027-01-02', '90');
  const candidates = ['88', '89', '91', '92'].map((k) => contract('2027-01-02', k));
  const wide = { bid: '0.74', ask: '1.20', at };

  it('is structural when the pick and every strike of its band are two-sided but wide', () => {
    const quotes = new Map([picked, ...candidates].map((c) => [c.symbol, wide]));
    expect(bandAllWide({ picked, candidates, quotes, now, maxSpreadPct: 30 })).toBe(true);
  });

  it('is transient when any quote is missing, and not wide when any strike passes', () => {
    const missing = new Map(candidates.slice(1).map((c) => [c.symbol, wide]));
    missing.set(picked.symbol, wide);
    expect(bandAllWide({ picked, candidates, quotes: missing, now, maxSpreadPct: 30 })).toBe(false);
    const oneGood = new Map([picked, ...candidates].map((c) => [c.symbol, wide]));
    oneGood.set(candidates[0]!.symbol, { bid: '1.00', ask: '1.10', at });
    expect(bandAllWide({ picked, candidates, quotes: oneGood, now, maxSpreadPct: 30 })).toBe(false);
  });

  it('counts a stale two-sided quote as not tradeable, like a wide one (Q1, 2026-12-02)', () => {
    // EFA at 11:30: 0.75/1.18 with the feed's own quote time 117 s old.
    const old = { bid: '0.75', ask: '1.18', at: '2026-12-02T15:28:08Z' };
    const fine = { bid: '1.00', ask: '1.10', at: '2026-12-02T15:28:08Z' };
    const quotes = new Map([picked, ...candidates].map((c) => [c.symbol, old]));
    expect(bandAllWide({ picked, candidates, quotes, now, maxSpreadPct: 30 })).toBe(true);
    // Narrow but stale everywhere is still not tradeable.
    const staleNarrow = new Map([picked, ...candidates].map((c) => [c.symbol, fine]));
    expect(bandAllWide({ picked, candidates, quotes: staleNarrow, now, maxSpreadPct: 30 })).toBe(
      true,
    );
    // A missing quote keeps the read transient.
    const missing = new Map(quotes);
    missing.delete(candidates[2]!.symbol);
    expect(bandAllWide({ picked, candidates, quotes: missing, now, maxSpreadPct: 30 })).toBe(false);
  });

  const row = (
    id: string,
    reason: string | null,
    eligibleAt: string,
    state: RejectionRow['state'] = 'rejected',
  ): RejectionRow => ({
    intentId: id,
    state,
    reason,
    eligibleAt: new Date(eligibleAt),
    orderGroupId: null,
    isOption: true,
  });

  it('never counts a sit-out day, its quote refusals, a deferral or a no-pick toward the pause', () => {
    const rows = [
      row('s', 'Risk check failed: option_sit_out', '2026-12-02T16:00:00Z'),
      row('w2', 'Risk check failed: option_spread_wide', '2026-12-02T16:00:00Z'),
      row('w1', 'Risk check failed: option_spread_wide', '2026-12-02T15:30:00Z'),
      row('m', 'Risk check failed: option_quote_missing', '2026-12-02T15:00:00Z'),
      row('d', 'Risk check failed: option_deferred', '2026-12-01T15:00:00Z'),
      row('n', 'Risk check failed: option_no_pick', '2026-11-30T15:00:00Z'),
    ];
    expect(decisionStates(rows, 3)).toEqual([]);
  });

  // Dec 3 (N550): S00101 refused on the quote Dec 1 and Dec 2, then at 10:00 on Dec 3.
  const dec3 = [
    row('d3', 'Risk check failed: option_spread_wide', '2026-12-03T15:00:03Z'),
    row('d2b', 'Risk check failed: option_spread_wide', '2026-12-02T16:00:00Z'),
    row('d2a', 'Risk check failed: option_spread_wide', '2026-12-02T15:00:00Z'),
    row('d1', 'Risk check failed: option_spread_wide', '2026-12-01T15:00:00Z'),
  ];

  it('Dec 3: counts refused quote days, so the first refusal of a third such day was the third in a row', () => {
    expect(decisionStates(dec3, 3)).toEqual(['rejected', 'rejected', 'rejected']);
  });

  it('N550: leaves out a day whose quote retries are still to run, legs of its combos too', () => {
    expect(decisionStates(dec3, 3, '2026-12-03')).toEqual(['rejected', 'rejected']);
    const combo = (id: string, reason: string, at: string): RejectionRow => ({
      ...row(id, `Risk check failed: ${reason}`, at),
      orderGroupId: 'g3',
    });
    const rows = [
      combo('s', 'option_spread_wide', '2026-12-03T15:00:00Z'),
      combo('b', 'option_quote_stale', '2026-12-03T15:00:00Z'),
      ...dec3.slice(1),
    ];
    expect(decisionStates(rows, 3, '2026-12-03')).toEqual(['rejected', 'rejected']);
    // Once the day is decided without a sit-out, it counts once.
    expect(decisionStates(rows, 3)).toEqual(['rejected', 'rejected', 'rejected']);
    // Equity rows and other refusals on the open day still count as before.
    const equity: RejectionRow = {
      ...row('e', 'Risk check failed: risk_max_daily_loss', '2026-12-03T15:10:00Z'),
      isOption: false,
    };
    expect(decisionStates([equity, ...dec3], 3, '2026-12-03')).toEqual([
      'rejected',
      'rejected',
      'rejected',
    ]);
  });

  it('still counts a wide day that was not a sit-out, once', () => {
    const rows = [
      row('w2', 'Risk check failed: option_spread_wide', '2026-12-02T16:00:00Z'),
      row('w1', 'Risk check failed: option_spread_wide', '2026-12-02T15:30:00Z'),
    ];
    expect(decisionStates(rows, 3)).toEqual(['rejected']);
  });
});

describe('P0 budget deferral (N506, check 1)', () => {
  it('goes again a minute later while the session lasts', () => {
    const t = Date.parse('2026-12-02T15:00:30Z');
    expect(budgetRetryAt(t)).toBe(t + BUDGET_RETRY_SEC * 1000);
    expect(budgetRetryAt(Date.parse('2026-12-02T20:59:30Z'))).toBeUndefined();
  });
});

describe('P4 Start warning (N511, check 6)', () => {
  const strikes = (spreads: number[], price: number): LiveChainStrike[] =>
    spreads.map((s, i) => ({
      strike: price - 4 + i,
      call: null,
      put: {
        iv: 0.2,
        delta: -(0.1 + i * 0.05),
        gamma: 0.01,
        openInterest: 100,
        volume: 5,
        spreadPct: s,
      },
      callGex: null,
      putGex: null,
    }));
  const view = (symbol: string, spreads: number[], price = 90): LiveChainView =>
    ({
      symbol,
      asOfDate: '2026-12-02',
      underlyingPrice: price,
      expiries: [
        { expiry: '2026-12-31', atmStrike: price, strikes: strikes(spreads, price) },
        {
          expiry: '2027-03-19',
          atmStrike: price,
          strikes: strikes([5, 5, 5, 5, 5, 5, 5, 5], price),
        },
      ] as unknown as LiveChainExpiry[],
    }) as LiveChainView;
  const rule = { right: 'put' as const, targetDte: 30, minDte: 21, maxSpreadPct: 30 };

  it('warns on an EFA-shaped chain: every strike near the pick wider than the limit', () => {
    const w = chainLiquidityWarning({
      view: view('EFA', [120, 95, 60, 47, 52, 70, 140, 171]),
      ...rule,
    });
    expect(w).toMatch(/^EFA's options are currently wider than the spread limit/);
    expect(w).toMatch(/Expect frequent sit-outs/);
  });

  it("doesn't warn on a SPYM-shaped chain (near strikes at 11-25% of mid)", () => {
    expect(
      chainLiquidityWarning({ view: view('SPYM', [40, 25, 18, 11, 14, 22, 25, 60]), ...rule }),
    ).toBeUndefined();
  });

  it('reads the strikes nearest a delta rule, and stays quiet with no spreads known', () => {
    expect(
      chainLiquidityWarning({
        view: view('EFA', [10, 12, 15, 90, 90, 90, 90, 90]),
        ...rule,
        delta: 0.1,
      }),
    ).toBeUndefined();
    expect(
      chainLiquidityWarning({
        view: view(
          'EFA',
          Array.from({ length: 8 }, () => null as unknown as number),
        ),
        ...rule,
      }),
    ).toBeUndefined();
  });

  it('works the spread out from bid and ask, a zero bid as 200%', () => {
    expect(spreadPctOf(0.74, 1.2)).toBe(47.42);
    expect(spreadPctOf(0, 0.5)).toBe(200);
    expect(spreadPctOf(null, 0.5)).toBeNull();
  });
});
