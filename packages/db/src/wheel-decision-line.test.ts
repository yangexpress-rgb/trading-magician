import { describe, expect, it } from 'vitest';
import { dayOverOf, placedLineOf } from './wheel-sales';

/** One of a decision's orders, as `decisionOrders` reads it. */
const row = (state: string, extra: Partial<Parameters<typeof dayOverOf>[0][number]> = {}) =>
  ({
    state,
    filled: '0',
    // S00108-ED, Dec 4: the 85.5 put canceled at 10:36:07 ET.
    terminalAt: state === 'canceled' ? new Date('2026-12-04T15:36:07Z') : null,
    averagePrice: null,
    side: 'sell_short',
    right: 'put',
    quantity: '1',
    orderGroupId: null,
    limitPrice: '1.10',
    detail: {},
    ...extra,
  }) as Parameters<typeof dayOverOf>[0][number];

describe('the day-over line after a placement ends unfilled (fill-mechanics note Item 2, N575)', () => {
  it('a Wheel put canceled unfilled says the day is over, at its time in ET by default', () => {
    expect(dayOverOf([row('rejected'), row('canceled')], true)?.text).toBe(
      "The order ended unfilled at 10:36 AM ET. A placement ends the day's entries, so there are no more tries today; the next decision is on the strategy's next scheduled day.",
    );
  });

  it("names the time in the reader's Profile time zone (N676)", () => {
    expect(
      dayOverOf([row('canceled')], true, { timeZone: 'America/Los_Angeles', locale: 'en-US' })
        ?.text,
    ).toMatch(/^The order ended unfilled at 7:36 AM PT\./);
  });

  it('says nothing while an order works, once one fills, with nothing placed, or before the day is decided', () => {
    expect(dayOverOf([row('acknowledged')], true)).toBeUndefined();
    expect(dayOverOf([row('filled', { filled: '1' })], true)).toBeUndefined();
    expect(dayOverOf([row('canceled', { filled: '1' })], true)).toBeUndefined();
    expect(dayOverOf([row('rejected')], true)).toBeUndefined();
    expect(dayOverOf([row('canceled')], false)).toBeUndefined();
  });
});

describe('the Sales line from how each order ended (fill-mechanics note Item 3, N576)', () => {
  // S00102-SD, Dec 4 12:00: sell the 685 put and 765 call, buy the 665 put and 771 call.
  const leg = (state: string, side: string, right: 'call' | 'put', extra = {}) =>
    row(state, {
      side,
      right,
      orderGroupId: 'g1',
      limitPrice: null,
      detail: { combo: { netLimit: '-2.36' } },
      terminalAt: state === 'canceled' ? new Date('2026-12-04T17:04:11Z') : null,
      ...extra,
    });
  const condor = (state: string, prices?: [string, string, string, string]) => [
    leg(state, 'sell_short', 'put', prices ? { averagePrice: prices[0], filled: '1' } : {}),
    leg(state, 'buy', 'put', prices ? { averagePrice: prices[1], filled: '1' } : {}),
    leg(state, 'sell_short', 'call', prices ? { averagePrice: prices[2], filled: '1' } : {}),
    leg(state, 'buy', 'call', prices ? { averagePrice: prices[3], filled: '1' } : {}),
  ];

  it('a set canceled unfilled is sent, never sold', () => {
    expect(placedLineOf(condor('canceled'))).toBe(
      'Sent a set (sell 1 call and 1 put, buy 2 contracts) at a $2.36 credit; canceled unfilled at 12:04 PM ET',
    );
  });

  it('a working set says so; a filled one is sold, with the credit it got', () => {
    expect(placedLineOf(condor('acknowledged'))).toBe(
      'Sent a set (sell 1 call and 1 put, buy 2 contracts) at a $2.36 credit; working',
    );
    expect(placedLineOf(condor('filled', ['4.16', '2.67', '2.04', '1.29']))).toBe(
      'Sold 1 call and 1 put; bought 2 contracts, for a $2.24 credit',
    );
  });

  it('a Wheel put: sent and canceled, or sold at its fill; nothing placed says so', () => {
    expect(placedLineOf([row('rejected'), row('canceled')])).toBe(
      'Sent an order to sell 1 put at $1.10; canceled unfilled at 10:36 AM ET',
    );
    expect(placedLineOf([row('filled', { filled: '1', averagePrice: '1.12' })])).toBe(
      'Sold 1 put at $1.12',
    );
    expect(placedLineOf([row('rejected')])).toBe('Nothing was placed');
  });
});
