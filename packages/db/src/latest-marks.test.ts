import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { positionPrice } from './latest-marks';

// S00083 on Dec 7 2026: Execution › Positions showed the call at $12.80 and the
// put at $22.03 (marks from an earlier session), the strategy page the broker's
// 2:14 PM prices, $9.26 and $30.67. One read now gives both pages the broker's.
const reportAt = new Date('2026-12-07T19:14:00Z');
const account = {
  brokerPositions: [
    { instrumentId: 'call', symbol: 'C', quantity: '1', averageCost: '10', price: '9.26' },
    { instrumentId: 'put', symbol: 'P', quantity: '1', averageCost: '25', price: '30.67' },
  ],
  brokerPositionsAt: reportAt,
};
const mark = (price: string, at: string, stale = false) => ({
  price: new Decimal(price),
  at: new Date(at),
  stale,
});

describe('positionPrice (N650)', () => {
  it("an earlier session's mark, never flagged stale, gives way to the broker's report", () => {
    const p = positionPrice(mark('12.80', '2026-12-04T20:59:00Z'), account, 'call');
    expect(p).toMatchObject({ broker: true, stale: false, at: reportAt });
    expect(p?.price.toString()).toBe('9.26');
    expect(
      positionPrice(mark('22.03', '2026-12-04T20:59:00Z'), account, 'put')?.price.toString(),
    ).toBe('30.67');
  });
  it('a current mark (within two valuation passes of the report) wins', () => {
    const p = positionPrice(mark('9.30', '2026-12-07T19:10:00Z'), account, 'call');
    expect(p).toMatchObject({ stale: false });
    expect(p?.broker).toBeUndefined();
    expect(p?.price.toString()).toBe('9.3');
  });
  it('a mark flagged stale gives way to the broker', () => {
    const p = positionPrice(mark('9.30', '2026-12-07T19:13:00Z', true), account, 'call');
    expect(p?.broker).toBe(true);
  });
  it('with no broker price, the old mark is kept and flagged stale with its own time', () => {
    const old = mark('12.80', '2026-12-04T20:59:00Z');
    const p = positionPrice(old, account, 'other');
    expect(p).toMatchObject({ stale: true, at: old.at });
    expect(p?.price.toString()).toBe('12.8');
  });
  it('with no broker report at all, the mark stands as the valuation flagged it', () => {
    const p = positionPrice(mark('12.80', '2026-12-04T20:59:00Z'), undefined, 'call');
    expect(p).toMatchObject({ stale: false });
    expect(positionPrice(undefined, undefined, 'call')).toBeUndefined();
  });
});

// S00096 on Dec 7 2026 after the close: the label read "Prices as of 4:00 PM"
// while SQQQ moved $47.10, $46.92, $46.90 between loads: the broker's
// after-hours price replaced the close's mark once the report ran ahead of it.
describe('positionPrice after the close (N653)', () => {
  const closeMark = mark('47.27', '2026-12-07T20:59:00Z');
  const evening = (at: string) => ({
    brokerPositions: [
      { instrumentId: 'sqqq', symbol: 'SQQQ', quantity: '94', averageCost: '43', price: '46.92' },
    ],
    brokerPositionsAt: new Date(at),
  });
  it("the session's last mark stays the price through the evening", () => {
    for (const at of ['2026-12-07T21:30:00Z', '2026-12-08T00:10:00Z', '2026-12-08T13:00:00Z']) {
      const p = positionPrice(closeMark, evening(at), 'sqqq');
      expect(p?.broker).toBeUndefined();
      expect(p?.price.toString()).toBe('47.27');
    }
  });
  it('once the next session opens, a mark from the last close gives way to the report', () => {
    const p = positionPrice(closeMark, evening('2026-12-08T14:45:00Z'), 'sqqq');
    expect(p?.broker).toBe(true);
  });
  it('a mark from an earlier session still gives way to an evening report', () => {
    const p = positionPrice(
      mark('45.00', '2026-12-04T20:59:00Z'),
      evening('2026-12-08T00:10:00Z'),
      'sqqq',
    );
    expect(p?.broker).toBe(true);
  });
});
