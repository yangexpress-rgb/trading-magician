import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { comboBuyingPower } from './combo';
import { soldOptionRisk } from './covered';
import { optionReserve } from './reserve';

const put = (strike: number, quantity: number) => ({ right: 'put' as const, strike, quantity });
const call = (strike: number, quantity: number) => ({ right: 'call' as const, strike, quantity });

describe('optionReserve (N470: one coverage rule)', () => {
  it('a put sold alone at strike 732 reserves exactly $73,200 (brief v0.2 §6 fixture)', () => {
    expect(optionReserve([put(732, -1)])?.toFixed(2)).toBe('73200.00');
    expect(optionReserve([put(732, -1)], { sets: 2 })?.toFixed(2)).toBe('146400.00');
  });

  it('a spread reserves the full width × sets, ignoring the credit', () => {
    expect(optionReserve([put(95, -1), put(90, 1)], { debit: -1.2, sets: 3 })?.toFixed(2)).toBe(
      '1500.00',
    );
  });

  it('a condor reserves its widest side, a debit adds what is paid', () => {
    const condor = [put(90, 1), put(95, -1), call(105, -1), call(110, 1)];
    expect(optionReserve(condor)?.toFixed(2)).toBe('500.00');
    expect(optionReserve([call(100, 1)], { debit: 2.5 })?.toFixed(2)).toBe('250.00');
  });

  it('a call sold without shares has no limit; with 100 shares a contract it reserves nothing', () => {
    expect(optionReserve([call(105, -1)])).toBeUndefined();
    expect(optionReserve([call(105, -1)], { sharesPerSet: 100 })?.toFixed(2)).toBe('0.00');
  });

  it('the pre-trade combo reserve and the sold put buying power use the same rule', () => {
    const legs = [put(95, -1), put(90, 1)];
    expect(comboBuyingPower(legs, -1.2)?.toString()).toBe(
      optionReserve(legs, { debit: -1.2 })?.toString(),
    );
    const r = soldOptionRisk({ right: 'put', strike: 732, contracts: 1, limit: 9.5 });
    expect(r.ok && r.buyingPower.toFixed(2)).toBe('73200.00');
    expect(r.ok && r.atRisk.equals(new Decimal('72250'))).toBe(true);
  });
});
