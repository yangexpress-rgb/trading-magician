import { describe, expect, it } from 'vitest';
import {
  closeAttemptText,
  describeEvent,
  describeHolding,
  formatPrice,
  orderOutcomeText,
} from './order-text';

const event = (kind: string, detail: Record<string, unknown>, toState: 'filled' | null = null) => ({
  seq: 1,
  source: 'broker',
  fromState: null,
  toState,
  kind,
  detail,
  providerAt: null,
  receivedAt: '2026-10-06T14:31:00Z',
});

describe('order timeline text', () => {
  it('describes risk checks, broker updates and manual cancels', () => {
    expect(describeEvent(event('risk_check', { risk: { ok: true } }))).toBe('Risk check passed');
    expect(
      describeEvent({
        ...event('risk_check', { risk: { ok: false, code: 'risk_collar' } }),
        toState: 'rejected',
      }),
    ).toBe('Risk check failed: Price collar');
    expect(
      describeEvent(
        event('broker_update', {
          update: { kind: 'fill', fill: { quantity: '10', price: '101.5' } },
        }),
      ),
    ).toBe('Filled 10 at $101.50');
    expect(describeEvent(event('cancel_requested', { reason: 'Canceled by you' }))).toBe(
      'Cancel requested (Canceled by you)',
    );
    expect(describeEvent(event('something_new', {}, 'filled'))).toBe('Now filled');
    // N574: a sold set's walk step names the set's net and the step.
    expect(describeEvent(event('option_reprice', { netLimit: '-2.18', step: 2, steps: 4 }))).toBe(
      'Set re-priced to a $2.18 credit (step 2 of 4)',
    );
    // N648: a single sold option's walk step names its price and the step.
    expect(describeEvent(event('option_reprice', { limitPrice: '0.93', step: 2, steps: 4 }))).toBe(
      'Re-priced to $0.93 (step 2 of 4)',
    );
  });

  it('names holdings and prices without relying on colour or sign alone', () => {
    expect(describeHolding('10')).toBe('Long 10');
    expect(describeHolding('-5')).toBe('Short 5');
    expect(formatPrice(null)).toBe('—');
    expect(formatPrice('99.12345')).toBe('$99.12');
  });
});

describe("the account's open batch on an order's record (N686)", () => {
  it('says the order was held, netted and filled internally against named runs', () => {
    expect(describeEvent(event('open_batch_held', { session: '2026-12-10' }))).toBe(
      "Held for the account's open batch at 9:27 AM ET, not sent yet",
    );
    expect(
      describeEvent(
        event('open_batch_netted', {
          symbol: 'COIN',
          against: ['S00112-SD Momentum', 'S00038-SD Mean reversion'],
          net: { direction: 'sell', quantity: '53' },
          atOpen: true,
        }),
      ),
    ).toBe(
      "Netted in the account's open batch against S00112-SD's and S00038-SD's orders: the net, sell 53 COIN, went to Alpaca as one market-on-open order",
    );
    expect(
      describeEvent(
        event('open_batch_fill', {
          side: 'crossed',
          against: ['S00112-SD Momentum', 'S00038-SD Mean reversion'],
          price: '104.41',
          priceSource: 'net_fill',
          booked: '4',
          quantity: '4',
        }),
      ),
    ).toBe(
      "Filled internally against S00112-SD's and S00038-SD's orders at the open, at $104.41, the account's net order's fill price",
    );
    expect(
      describeEvent(
        event('broker_update', {
          update: {
            kind: 'fill',
            rawStatus: 'filled_internally',
            fill: { quantity: '4', price: '104.41' },
          },
        }),
      ),
    ).toBe('Filled internally 4 at $104.41');
  });
});

describe('close outcomes say why and when (N827)', () => {
  const when = (iso: string) => `at ${iso}`;
  it('gives an ended order its time and reason', () => {
    expect(
      orderOutcomeText(
        {
          state: 'failed',
          reason: 'options market orders are only allowed during market hours',
          terminalAt: '2026-12-24T04:29:02Z',
          createdAt: '2026-12-24T04:28:55Z',
        },
        when,
      ),
    ).toBe('at 2026-12-24T04:29:02Z: options market orders are only allowed during market hours');
  });
  it('never leaves an ended order bare', () => {
    expect(
      orderOutcomeText(
        { state: 'rejected', reason: null, terminalAt: null, createdAt: '2026-12-24T04:28:55Z' },
        when,
      ),
    ).toBe('at 2026-12-24T04:28:55Z: no reason was recorded');
  });
  it('has nothing to add for a working or filled order', () => {
    expect(
      orderOutcomeText({ state: 'filled', reason: null, terminalAt: null, createdAt: 'x' }, when),
    ).toBeNull();
  });
  it('words a failed, held and working close', () => {
    const a = {
      intentId: 'o1',
      state: 'failed' as const,
      reason: 'options market orders are only allowed during market hours',
      requestedAt: 'r',
      endedAt: 'e',
      heldForOpen: false,
    };
    expect(closeAttemptText(a, when)).toBe(
      'Your close failed at e: options market orders are only allowed during market hours. It is still open.',
    );
    expect(
      closeAttemptText(
        { ...a, state: 'ready', reason: null, endedAt: null, heldForOpen: true },
        when,
      ),
    ).toBe(
      'Your close (asked at r) waits for the market to open: options can only be closed in market hours.',
    );
    expect(
      closeAttemptText({ ...a, state: 'acknowledged', reason: null, endedAt: null }, when),
    ).toBe('Your close is working (asked at r).');
  });
  it('describes the held-for-open note', () => {
    expect(
      describeEvent({
        seq: 1,
        source: 'app',
        fromState: 'ready',
        toState: 'ready',
        kind: 'held_for_open',
        detail: {},
        providerAt: null,
        receivedAt: 'x',
      } as Parameters<typeof describeEvent>[0]),
    ).toContain('Held for the next open');
  });
});
