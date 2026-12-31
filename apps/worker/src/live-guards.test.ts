import type { Quote } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { ML_SCORE_METRIC } from '@tm/domain';
import { livePriceCheck, readsStudio, runawayReason, studioStaleReason } from './live-guards';

const now = new Date('2027-01-19T15:00:00Z');
const quote = (over: Partial<Quote> = {}): Quote => ({
  instrumentId: 'i',
  symbol: 'SPY',
  bid: new Decimal('99.9'),
  ask: new Decimal('100.1'),
  last: new Decimal('100'),
  size: new Decimal('100'),
  at: new Date(now.getTime() - 5_000).toISOString(),
  receivedAt: now.toISOString(),
  source: 'test',
  marketOpen: true,
  ...over,
});

describe('live price check (N961)', () => {
  it('lets a price within 5% of the middle of bid and ask go', () => {
    expect(livePriceCheck({ orderPrice: new Decimal('104'), quote: quote(), now }).kind).toBe('ok');
    expect(livePriceCheck({ orderPrice: undefined, quote: quote(), now }).kind).toBe('ok');
  });

  it('refuses a price further away, with the figures', () => {
    const r = livePriceCheck({ orderPrice: new Decimal('106'), quote: quote(), now });
    expect(r).toMatchObject({ kind: 'refuse' });
    expect(r.kind === 'refuse' && r.reason).toMatch(/6\.0% from SPY's market price 100\.00/);
  });

  it('waits with no price, a stale price or a halt', () => {
    const p = new Decimal('100');
    expect(livePriceCheck({ orderPrice: p, quote: undefined, now }).kind).toBe('wait');
    const old = quote({ at: new Date(now.getTime() - 120_000).toISOString() });
    expect(livePriceCheck({ orderPrice: p, quote: old, now }).kind).toBe('wait');
    expect(livePriceCheck({ orderPrice: p, quote: quote({ halted: true }), now }).kind).toBe(
      'wait',
    );
  });

  it('uses the last trade when the quote is one-sided', () => {
    const q = quote({ bid: new Decimal(0), last: new Decimal('50') });
    expect(livePriceCheck({ orderPrice: new Decimal('100'), quote: q, now }).kind).toBe('refuse');
  });
});

describe('runaway breaker (N961)', () => {
  it('trips at 10 live orders in ten minutes or 40 in a day', () => {
    expect(runawayReason({ tenMinutes: 9, day: 39 })).toBeUndefined();
    expect(runawayReason({ tenMinutes: 10, day: 10 })).toMatch(/10 live orders in 10 minutes/);
    expect(runawayReason({ tenMinutes: 1, day: 40 })).toMatch(/40 live orders today/);
  });
});

describe('Studio-freshness guard (N961)', () => {
  it('applies only to strategies that read model scores', () => {
    expect(readsStudio({ entry: { condition: { metric: ML_SCORE_METRIC, params: {} } } })).toBe(
      true,
    );
    expect(readsStudio({ entry: { condition: { metric: 'close', params: {} } } })).toBe(false);
  });

  it('stops entries once the Studio has been silent over 30 minutes', () => {
    expect(studioStaleReason(undefined)).toBeUndefined();
    expect(studioStaleReason(30)).toBeUndefined();
    expect(studioStaleReason(45)).toMatch(/not reported for 45 minutes/);
  });
});
