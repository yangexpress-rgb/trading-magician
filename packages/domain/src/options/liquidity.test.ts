import { describe, expect, it } from 'vitest';
import { chooseLiquidStrike, nearbyStrikes, type ContractListEntry } from '.';
import { decisionStates, type RejectionRow } from '../execution/rejections';
import { quoteRetryAt, wheelDecisionDue } from '../strategy/wheel';

// Dec 1 2026, EEM puts expiring Jan 16 2027: the half-dollar strikes the rule
// picked (59.5 / 57.5) were wide; the whole strikes beside them were 4-8% wide.
const put = (strike: string, openInterest?: number): ContractListEntry => ({
  symbol: `EEM270116P${String(Number(strike) * 1000).padStart(8, '0')}`,
  expiry: '2027-01-16',
  right: 'put',
  strike,
  multiplier: '100',
  standard: true,
  ...(openInterest !== undefined ? { openInterest } : {}),
});
const list = [
  put('57', 900),
  put('57.5', 4),
  put('58', 1200),
  put('58.5', 10),
  put('59', 2100),
  put('59.5', 23),
  put('60', 5400),
  put('60.5', 15),
  put('61', 3000),
];
const at = '2026-12-01T15:00:01Z';
const now = new Date('2026-12-01T15:00:05Z');
const q = (bid: string, ask: string) => ({ bid, ask, at });
const sym = (k: string) => list.find((c) => c.strike === k)!.symbol;
const quotes = new Map([
  [sym('59.5'), q('0.90', '1.40')],
  [sym('57.5'), q('0.45', '0.80')],
  [sym('57'), q('0.40', '0.42')],
  [sym('58'), q('0.55', '0.58')],
  [sym('58.5'), q('0.50', '0.90')],
  [sym('59'), q('0.80', '0.84')],
  [sym('60'), q('1.20', '1.26')],
  [sym('60.5'), q('1.30', '2.00')],
  [sym('61'), q('1.60', '1.70')],
]);

describe('N478 liquidity-aware strikes (Dec 1 EEM replay)', () => {
  it('lists up to two strikes each side, nearest first', () => {
    const near = nearbyStrikes(list, put('59.5'), { decisionDate: '2026-12-01' });
    expect(near.map((c) => c.strike)).toEqual(['59', '60', '58.5', '60.5']);
  });

  it('never offers a strike under the floor or one another leg uses', () => {
    const near = nearbyStrikes(list, put('59.5'), {
      decisionDate: '2026-12-01',
      strikeFloor: '59',
      exclude: new Set([sym('60')]),
    });
    expect(near.map((c) => c.strike)).toEqual(['59', '60.5']);
  });

  it('swaps the wide half-dollar strike for a whole one that passes, and says why', () => {
    const r = chooseLiquidStrike({
      underlying: 'EEM',
      picked: put('59.5'),
      candidates: nearbyStrikes(list, put('59.5'), { decisionDate: '2026-12-01' }),
      quotes,
      now,
      maxSpreadPct: 30,
      failure: 'its spread was 43.48% of the mid, the limit is 30%',
    });
    // 59 and 60 tie on distance; 60 has the higher open interest.
    expect(r?.contract.strike).toBe('60');
    expect(r?.swap).toMatchObject({ targetStrike: '59.5', chosenStrike: '60' });
    expect(r?.swap.why).toContain('whole-dollar strike');
    expect(r?.swap.why).toContain('open interest 5400');
  });

  it('the short leg swaps too, never onto the long leg', () => {
    const r = chooseLiquidStrike({
      underlying: 'EEM',
      picked: put('57.5'),
      candidates: nearbyStrikes(list, put('57.5'), {
        decisionDate: '2026-12-01',
        exclude: new Set([sym('60')]),
      }),
      quotes,
      now,
      maxSpreadPct: 30,
      failure: 'wide',
    });
    expect(r?.contract.strike).toBe('58');
  });

  it('sits out when no strike nearby passes (EFA on Dec 1)', () => {
    const wide = new Map([...quotes].map(([s]) => [s, q('0.24', '3.04')] as const));
    const r = chooseLiquidStrike({
      underlying: 'EFA',
      picked: put('59.5'),
      candidates: nearbyStrikes(list, put('59.5'), { decisionDate: '2026-12-01' }),
      quotes: wide,
      now,
      maxSpreadPct: 30,
      failure: 'wide',
    });
    expect(r).toBeUndefined();
  });
});

describe('N480 one refused decision is one rejection (Dec 1 S00102 replay)', () => {
  const ten = new Date('2026-12-01T15:00:00Z');
  const leg = (i: number, over: Partial<RejectionRow> = {}): RejectionRow => ({
    intentId: `leg${i}`,
    state: 'rejected',
    reason: 'Risk check failed: option_spread_wide',
    eligibleAt: ten,
    orderGroupId: 'combo-1',
    isOption: true,
    ...over,
  });

  it("counts the XLK set's four refused legs as one rejection", () => {
    const states = decisionStates([leg(1), leg(2), leg(3), leg(4)], 3);
    expect(states).toEqual(['rejected']);
  });

  it('counts a morning of quote retries as one rejection', () => {
    const retry = (min: number, i: number) =>
      leg(i, {
        eligibleAt: new Date(ten.getTime() + min * 60_000),
        orderGroupId: `combo-${min}`,
      });
    expect(decisionStates([retry(60, 1), retry(30, 2), retry(0, 3)], 3)).toEqual(['rejected']);
  });

  it('other refusals count by decision; equity orders one by one', () => {
    const rows: RejectionRow[] = [
      leg(1, { reason: 'Risk check failed: option_contract', orderGroupId: 'a' }),
      leg(2, { reason: 'Risk check failed: option_contract', orderGroupId: 'a' }),
      leg(3, { reason: 'Risk check failed: option_contract', orderGroupId: 'b' }),
      { ...leg(4), isOption: false, orderGroupId: null, reason: 'x' },
      { ...leg(5), isOption: false, orderGroupId: null, reason: 'x' },
    ];
    expect(decisionStates(rows, 3)).toEqual(['rejected', 'rejected', 'rejected']);
  });

  it('a decision with one leg that went is not a rejection', () => {
    expect(decisionStates([leg(1), leg(2, { state: 'filled', reason: null })], 3)).toEqual([
      'filled',
    ]);
  });
});

describe('N480 quote retries every 30 minutes until 12:00 ET', () => {
  const et = (hhmm: string) => Date.parse(`2026-12-01T${hhmm}:00-05:00`);
  it('retries at the next bar, the last at 12:00', () => {
    expect(quoteRetryAt(et('10:00') + 3000)).toBe(et('10:30'));
    expect(quoteRetryAt(et('11:30') + 3000)).toBe(et('12:00'));
    expect(quoteRetryAt(et('12:00') + 3000)).toBeUndefined();
  });

  it('the decision waits for its retry, then is due again', () => {
    const sched = { which: 'first', bar: '30m', days: 'daily' } as const;
    const retry = { day: '2026-12-01', at: new Date(et('10:30')).toISOString() };
    expect(wheelDecisionDue(sched, et('10:15'), undefined, retry)).toBeUndefined();
    expect(wheelDecisionDue(sched, et('10:30') + 1000, undefined, retry)).toBe('2026-12-01');
    expect(wheelDecisionDue(sched, et('10:30') + 1000, '2026-12-01', retry)).toBeUndefined();
  });
});
