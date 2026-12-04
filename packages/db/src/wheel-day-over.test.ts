import { describe, expect, it } from 'vitest';
import { dayOverOf } from './wheel-sales';

/** One of a decision's orders, as `decisionOrders` reads it. */
const row = (state: string, extra: Partial<Parameters<typeof dayOverOf>[0][number]> = {}) =>
  ({
    state,
    filled: '0',
    // S00108-ED, Dec 4: the 85.5 put canceled at 10:36:07 ET.
    terminalAt: state === 'canceled' ? new Date('2026-12-04T15:36:07Z') : null,
    side: 'sell_short',
    right: 'put',
    quantity: '1',
    orderGroupId: null,
    limitPrice: '1.10',
    detail: {},
    ...extra,
  }) as Parameters<typeof dayOverOf>[0][number];

describe('the day-over line after a placement ends unfilled (fill-mechanics note Item 2, N575)', () => {
  it('a Wheel put canceled unfilled says the day is over, at its New York time', () => {
    expect(dayOverOf([row('rejected'), row('canceled')], true)?.text).toBe(
      "The order ended unfilled at 10:36 ET. A placement ends the day's entries, so there are no more tries today; the next decision is on the strategy's next scheduled day.",
    );
  });

  it('says nothing while an order works, once one fills, with nothing placed, or before the day is decided', () => {
    expect(dayOverOf([row('acknowledged')], true)).toBeUndefined();
    expect(dayOverOf([row('filled', { filled: '1' })], true)).toBeUndefined();
    expect(dayOverOf([row('canceled', { filled: '1' })], true)).toBeUndefined();
    expect(dayOverOf([row('rejected')], true)).toBeUndefined();
    expect(dayOverOf([row('canceled')], false)).toBeUndefined();
  });
});
