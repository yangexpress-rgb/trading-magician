import { describe, expect, it } from 'vitest';
import { diagnoseAtm, diagnosisText } from './atm-diagnosis';
import type { DeriveRow } from './derive';

const row = (
  expiry: string,
  strike: number,
  right: 'call' | 'put',
  bid: number | null,
  ask: number | null,
  iv: number | null = null,
): DeriveRow => ({
  expiry,
  strike,
  right,
  bid,
  ask,
  volume: null,
  openInterest: null,
  iv,
  delta: null,
  gamma: null,
});

const base = { asOfDate: '2026-12-09', S: 100, r: 0, q: 0 };

describe('diagnoseAtm (N656)', () => {
  it('names why each ATM leg gave no IV', () => {
    const e = '2027-01-08'; // 30 days
    const cases: [DeriveRow, string][] = [
      [row(e, 100, 'call', null, null), 'no_quote'],
      [row(e, 100, 'call', 0, 1.2), 'no_bid'],
      [row(e, 100, 'call', 1, null), 'no_ask'],
      [row(e, 100, 'call', 1.2, 1.2), 'crossed'],
      [row(e, 100, 'call', 1, 2.4), 'wide'],
      [row(e, 100, 'call', 2, 2.2), 'no_solve'],
      [row(e, 100, 'call', 2, 2.2, 0.2), 'iv'],
    ];
    for (const [leg, reason] of cases) {
      const [d] = diagnoseAtm({ ...base, rows: [leg] });
      expect(d?.call.reason).toBe(reason);
      expect(d?.put.reason).toBe('no_contract');
    }
  });

  it('counts band strikes with an IV either side of the forward', () => {
    const e = '2027-01-08';
    const rows = [
      row(e, 100, 'call', 1, 3),
      row(e, 100, 'put', 1, 3),
      row(e, 97.5, 'put', 1, 1.1, 0.2),
      row(e, 102.5, 'call', 1, 1.1, 0.2),
      row(e, 105, 'call', 0.5, 0.6, 0.2),
      row(e, 110, 'call', 0.1, 0.2, 0.2), // outside the 5.00% band
    ];
    const [d] = diagnoseAtm({ ...base, rows });
    expect(d).toMatchObject({ atm: 100, bandBelow: 1, bandAbove: 2, bandStrikes: 4 });
    expect(d?.call).toMatchObject({ reason: 'wide', spreadPct: 100 });
    expect(diagnosisText(d!)).toBe(
      '2027-01-08 30d atm 100 F 100.00: C wide 1/3 (100.00%) · P wide 1/3 (100.00%) · band 1↓/2↑ of 4',
    );
  });

  it('orders expiries nearest 30 days first and skips ones under 2 days', () => {
    const rows = ['2026-12-10', '2026-12-18', '2027-01-08', '2027-03-19', '2027-06-18'].map((e) =>
      row(e, 100, 'call', 1, 1.1, 0.2),
    );
    expect(diagnoseAtm({ ...base, rows }).map((d) => d.days)).toEqual([30, 9, 100, 191]);
    expect(diagnoseAtm({ ...base, rows, limit: 2 })).toHaveLength(2);
  });
});
