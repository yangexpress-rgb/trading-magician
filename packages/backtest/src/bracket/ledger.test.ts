import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { BracketLedger, LedgerError, bracketCosts, commissionFor, reservationFor } from './ledger';
import { bracketShares, maxEntryPrice } from './sizing';

const d = (v: Decimal.Value) => new Decimal(v);
const S1 = bracketCosts({ commissionPerShare: '0', commissionMin: '0', slippageBps: '5' });
const S4 = bracketCosts({ commissionPerShare: '0.0035', commissionMin: '0', slippageBps: '5' });
const base = (over: Partial<Parameters<typeof bracketShares>[0]> = {}) => ({
  equity: d(100_000),
  maxEntry: d(50),
  stop: d(48),
  riskPct: d('0.5'),
  minShares: 3,
  available: d(100_000),
  costs: S1,
  ...over,
});

describe('maximum entry price (section 1, A7)', () => {
  it('is S ÷ 0.92 rounded down to the tick', () => {
    expect(maxEntryPrice(d(46), d('0.92')).toString()).toBe('50');
    // 47 ÷ 0.92 = 51.0869…, down to 51.08.
    expect(maxEntryPrice(d(47), d('0.92')).toString()).toBe('51.08');
    // Below $1 the tick is $0.0001: 0.5 ÷ 0.92 = 0.543478…
    expect(maxEntryPrice(d('0.5'), d('0.92')).toString()).toBe('0.5434');
  });
});

describe('sizing (D4, D1–D3)', () => {
  it('D1: equity 100,000 and U − S = 2.00 give 250 shares', () => {
    expect(bracketShares(base())).toMatchObject({
      planned: d(250),
      shares: d(250),
      binding: 'risk',
      budget: d(500),
    });
  });

  it('D3: free cash for 150 shares caps it, and says so', () => {
    // 150 shares at U = 50 with 5 bps allowance = 7,503.75.
    const r = bracketShares(base({ available: d('7503.75') }));
    expect(r).toMatchObject({ planned: d(250), shares: d(150), binding: 'cash' });
    expect(r.reservation.toString()).toBe('7503.75');
    expect(bracketShares(base({ available: d('7503.74') })).shares.toString()).toBe('149');
  });

  it('applies the order-size and exposure limits, in order', () => {
    expect(bracketShares(base({ maxOrderNotional: d(5_000) }))).toMatchObject({
      shares: d(100),
      binding: 'order_size',
    });
    expect(bracketShares(base({ maxExposure: d(10_000), exposureUsed: d(6_000) }))).toMatchObject({
      shares: d(80),
      binding: 'exposure',
    });
  });

  it('A6: fewer than 3 planned shares place nothing', () => {
    const r = bracketShares(base({ equity: d(1_000) })); // 5 ÷ 2 = 2 shares
    expect(r).toMatchObject({ planned: d(2), shares: d(0), problem: 'below_minimum_shares' });
  });

  it('refuses a stop at or above U', () => {
    expect(bracketShares(base({ stop: d(50) })).problem).toBe('no_risk');
  });

  it('D2: sizes from equity marked to market at the confirmation close, not cost', () => {
    const l = new BracketLedger(100_000, S1);
    l.reserve('e1', 'A', d(1000), d(50));
    l.buy('e1', d(1000), d(50));
    // A 10% open loss on 50,000 held: equity 95,000, so the budget is 475.
    const equity = l.equity(() => d(45));
    expect(equity.toString()).toBe('95000');
    expect(bracketShares(base({ equity })).shares.toString()).toBe('237');
  });
});

describe('reservations (O2, D4, D5, requirement 3)', () => {
  it('holds Q × U + commission + Q × U × bps ÷ 10,000', () => {
    expect(reservationFor(d(100), d(50), S1).toString()).toBe('5002.5');
    // S4: + 100 × 0.0035 = 0.35.
    expect(reservationFor(d(100), d(50), S4).toString()).toBe('5002.85');
  });

  it('D4: a second signal sees cash less the first entry’s reservation', () => {
    const l = new BracketLedger(10_000, S1);
    l.reserve('e1', 'A', d(100), d(50));
    expect(l.availableCash.toString()).toBe('4997.5');
    const second = bracketShares(base({ available: l.availableCash }));
    expect(second).toMatchObject({ shares: d(99), binding: 'cash' });
  });

  it('D5, P1: a partial fill keeps the rest reserved; a cancel releases it', () => {
    const l = new BracketLedger(10_000, S1);
    l.reserve('e1', 'A', d(100), d(50));
    l.buy('e1', d(40), d('49.5'));
    expect(l.reservation('e1').toString()).toBe('3001.5'); // 60 × 50 × 1.0005
    expect(l.totalCash.toString()).toBe('8020'); // 10,000 − 40 × 49.50
    expect(l.availableCash.toString()).toBe('5018.5');
    expect(l.release('e1', 'expired').toString()).toBe('3001.5');
    expect(l.reservedCash.toString()).toBe('0');
    expect(l.availableCash.toString()).toBe('8020');
  });

  it('PR 978 review: a minimum per fill can leave the open rest under-reserved, so it is refused', () => {
    // Cash $101; 10 shares at a $10 limit; $1 minimum per fill; no slippage.
    const MIN = bracketCosts({ commissionPerShare: '0', commissionMin: '1', slippageBps: '0' });
    expect(reservationFor(d(10), d(10), MIN).toString()).toBe('101');
    // First fill of 5: 5 × 10 + the $1 minimum leaves $50 …
    const cashAfter = d(101)
      .minus(d(5).times(10))
      .minus(commissionFor(d(5), MIN));
    expect(cashAfter.toString()).toBe('50');
    // … while the 5 still open need 5 × 10 + another $1 minimum: $51, more than the cash.
    expect(reservationFor(d(5), d(10), MIN).toString()).toBe('51');
    expect(reservationFor(d(5), d(10), MIN).gt(cashAfter)).toBe(true);
    // So the ledger refuses the setting up front instead of failing at the fill.
    expect(() => new BracketLedger(101, MIN)).toThrow(/minimum commission per fill/);
    // S0–S4 have no minimum and are unaffected; with S4 the same order reserves and fills.
    const l = new BracketLedger(101, S4);
    const s4 = bracketCosts({ commissionPerShare: '0.0035', commissionMin: '0', slippageBps: '0' });
    const l0 = new BracketLedger('100.035', s4);
    l0.reserve('e1', 'A', d(10), d(10));
    l0.buy('e1', d(5), d(10));
    expect(l0.reservation('e1').toString()).toBe('50.0175');
    expect(l0.availableCash.toString()).toBe('0');
    expect(l.availableCash.toString()).toBe('101');
  });

  it('refuses a limit fill above its maximum entry (E6)', () => {
    const l = new BracketLedger(10_000, S1);
    l.reserve('e1', 'A', d(10), d(50));
    expect(() => l.buy('e1', d(10), d('50.01'))).toThrow(LedgerError);
  });
});

describe('equity and cash terms (clarification F, P2, P3, H3)', () => {
  it('P2: a working entry leaves equity alone; reserved is never added', () => {
    const l = new BracketLedger(10_000, S1);
    l.reserve('e1', 'A', d(100), d(50));
    expect(l.equity(() => undefined).toString()).toBe('10000');
    expect(l.totalCash.toString()).toBe('10000');
    expect(l.reservedCash.toString()).toBe('5002.5');
  });

  it('P3: partial exit, then close: every check holds at each event', () => {
    const l = new BracketLedger(10_000, S4);
    l.reserve('e1', 'A', d(100), d(50));
    l.buy('e1', d(100), d('49.5'));
    l.sell('A', d(33), d(57));
    expect(l.sharesHeld('A').toString()).toBe('67');
    l.sell('A', d(67), d(52));
    expect(l.sharesHeld('A').toString()).toBe('0');
    expect(l.equity(() => undefined).eq(l.totalCash)).toBe(true);
    expect(() => l.sell('A', d(1), d(52))).toThrow(LedgerError);
  });

  it('S4: 100 in and 100 out cost $0.70, in one exit or several', () => {
    const one = new BracketLedger(10_000, S4);
    one.reserve('e1', 'A', d(100), d(50));
    one.buy('e1', d(100), d('49.5'));
    one.sell('A', d(100), d(52));
    expect(one.commissions.toString()).toBe('0.7');
    const parts = new BracketLedger(10_000, S4);
    parts.reserve('e1', 'A', d(100), d(50));
    parts.buy('e1', d(40), d('49.5'));
    parts.buy('e1', d(60), d('49.5'));
    for (const n of [33, 7, 1, 59]) parts.sell('A', d(n), d(52));
    expect(parts.commissions.toString()).toBe('0.7');
    // Canceled shares pay nothing.
    const canceled = new BracketLedger(10_000, S4);
    canceled.reserve('e1', 'A', d(100), d(50));
    canceled.buy('e1', d(40), d('49.5'));
    canceled.release('e1', 'expired');
    canceled.sell('A', d(40), d(52));
    expect(canceled.commissions.toString()).toBe('0.28');
  });

  it('keeps the commission unrounded per fill', () => {
    expect(commissionFor(d(1), S4).toString()).toBe('0.0035');
  });
});

describe('costs charged once (clarification A, E5)', () => {
  it('limit entry (T01–T05 fixture): S 46, U 50, filled at a 49.50 open, stop-out sale at 54 less 5 bps', () => {
    const u = maxEntryPrice(d(46), d('0.92'));
    expect(u.toString()).toBe('50');
    const l = new BracketLedger(100_000, S4);
    l.reserve('e1', 'A', d(100), u);
    l.buy('e1', d(100), d('49.5')); // a limit fills at the open, with no slippage, and never above U
    const exitBase = d(54);
    const exit = exitBase.times(d(1).minus(d(5).div(10_000))); // 53.973
    l.sell('A', d(100), exit, exitBase);
    const entryCost = d(100).times('49.5');
    const proceeds = d(100).times(exit);
    const r = proceeds
      .minus(entryCost)
      .minus(l.commissions)
      .div(d(100).times(d('49.5').minus(46)));
    // (5,397.30 − 4,950.00 − 0.70) ÷ (100 × 3.50) = 1.276
    expect(r.toString()).toBe('1.276');
    expect(l.commissions.toString()).toBe('0.7');
    expect(l.slippage.toString()).toBe('2.7'); // reported, not subtracted again
    expect(l.totalCash.toString()).toBe(
      d(100_000).minus(entryCost).plus(proceeds).minus('0.7').toString(),
    );
  });

  it('market fixture: buy at a 50 open plus 5 bps, sell at 54 less 5 bps', () => {
    const l = new BracketLedger(100_000, S1);
    l.reserve('m1', 'A', d(100), d('50.025'));
    l.buy('m1', d(100), d('50.025'), d(50));
    l.sell('A', d(100), d('53.973'), d(54));
    // Slippage sits in the prices once: 2.50 in and 2.70 out, reported as 5.20.
    expect(l.slippage.toString()).toBe('5.2');
    expect(l.totalCash.toString()).toBe('100394.8');
  });
});
