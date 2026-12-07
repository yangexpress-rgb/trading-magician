import { describe, expect, it } from 'vitest';
import { describeEvent, describeHolding, formatPrice } from './order-text';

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
    expect(formatPrice('99.12345')).toBe('$99.1235');
  });
});
