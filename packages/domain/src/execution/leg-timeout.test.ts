import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  MARKET_LEG_TIMEOUT_SEC,
  legTimeoutMs,
  legTimeoutStart,
  planCycle,
  unsentExpired,
  newCycleState,
  type LegRecord,
} from './cycle';
import { collarAtRelease, collarWaitReason } from './risk';
import type { StrategyDefinition } from '../strategy/schema';

/**
 * N475: the leg timeout runs from the broker's acceptance, 180 s for market
 * orders, never from the open for an order queued overnight; replayed on the
 * Dec 1, 2026 open (9:30 New York = 14:30 UTC).
 */
const at = (hms: string) => Date.parse(`2026-12-01T${hms}Z`);
const OPEN = at('14:30:00.000');

describe('leg timeout clock (N475)', () => {
  it('starts at acceptance, else the send, else not at all', () => {
    expect(
      legTimeoutStart({
        acknowledgedAt: new Date(at('14:30:04.755')),
        submittedAt: new Date(at('14:30:00.554')),
      }),
    ).toBe(at('14:30:04.755'));
    expect(
      legTimeoutStart({ acknowledgedAt: null, submittedAt: new Date(at('14:30:21.813')) }),
    ).toBe(at('14:30:21.813'));
    expect(legTimeoutStart({ acknowledgedAt: null, submittedAt: null })).toBeUndefined();
  });

  it('gives market orders 180 s and keeps the strategy timeout for limits', () => {
    expect(MARKET_LEG_TIMEOUT_SEC).toBe(180);
    expect(legTimeoutMs('market', 60)).toBe(180_000);
    expect(legTimeoutMs('limit', 60)).toBe(60_000);
    expect(legTimeoutMs(undefined, 60)).toBe(60_000);
    // A strategy that already allows longer keeps its own.
    expect(legTimeoutMs('market', 300)).toBe(300_000);
  });

  it('ends an unsent order only once its session has closed', () => {
    expect(unsentExpired(OPEN, at('14:31:04'))).toBe(false);
    expect(unsentExpired(OPEN, at('20:59:59'))).toBe(false);
    expect(unsentExpired(OPEN, at('21:00:00'))).toBe(true);
  });
});

/** Two concurrent Entry legs, so the multi-leg timeout applies (§6.7). */
function pair(): StrategyDefinition {
  const order = (id: string) => ({
    id,
    instrumentId: id,
    side: 'buy',
    quantity: { type: 'units', value: '10' },
    orderType: 'market',
    timeInForce: 'day',
    timing: { mode: 'immediate' },
  });
  return {
    entry: { orders: [order('a'), order('b')] },
    exit: { orders: [] },
    execution: {
      multiLegPolicy: 'concurrent',
      legTimeoutSec: 60,
      onLegFailure: 'cancel_remaining',
      entryMilestone: 'full_fill',
      reentry: { mode: 'single_cycle' },
      marketHoursPolicy: 'queue',
      holidayCalendar: 'NYSE',
      staleDataSec: 60,
    },
  } as unknown as StrategyDefinition;
}

function leg(id: string, extra: Partial<LegRecord>): LegRecord {
  return {
    legId: id,
    phase: 'entry',
    attempt: 1,
    intentId: `intent-${id}`,
    instrumentId: id,
    direction: 'buy',
    state: 'acknowledged',
    quantity: new Decimal(90),
    filled: new Decimal(0),
    // Decided overnight, so it could first trade at the open: the old clock's start.
    placedAt: at('04:40:37'),
    activeFrom: OPEN,
    cancelRequested: false,
    ...extra,
  };
}

const plan = (legs: LegRecord[], now: number) =>
  planCycle({
    definition: pair(),
    cycle: newCycleState(at('04:40:00')),
    legs,
    positions: new Map(),
    now,
  });

describe('Dec 1 open replayed on the new clock (N475)', () => {
  // S00107: sent 9:30:00.6, accepted by Alpaca 9:30:04.8. S00069: sent 9:30:21.8, accepted 9:30:38.8.
  const s107 = leg('a', { orderType: 'market', timeoutFrom: at('14:30:04.755') });
  const s069 = leg('b', { orderType: 'market', timeoutFrom: at('14:30:38.839') });

  it('cancels neither at 9:31, where the old clock canceled both', () => {
    expect(plan([s107, s069], at('14:31:04')).cancel).toEqual([]);
    // The old clock (from the open, 60 s) would have:
    const old = [leg('a', {}), leg('b', {})];
    expect(plan(old, at('14:31:04')).cancel.map((c) => c.reason)).toEqual([
      'leg_timeout',
      'leg_timeout',
    ]);
  });

  it('still cancels a market order unfilled 180 s after acceptance', () => {
    expect(plan([s107, s069], at('14:33:04.700')).cancel).toEqual([]);
    expect(plan([s107, s069], at('14:33:04.800')).cancel).toEqual([
      { intentId: 'intent-a', reason: 'leg_timeout' },
    ]);
    expect(plan([s107, s069], at('14:33:39')).cancel.map((c) => c.intentId)).toEqual([
      'intent-a',
      'intent-b',
    ]);
  });

  it('times a limit order 60 s from acceptance', () => {
    const limit = leg('a', { orderType: 'limit', timeoutFrom: at('14:30:04.755') });
    expect(plan([limit, s069], at('14:31:04.700')).cancel).toEqual([]);
    expect(plan([limit, s069], at('14:31:04.800')).cancel.map((c) => c.intentId)).toEqual([
      'intent-a',
    ]);
  });

  it('never times out an order not yet sent; it ends at the close as not sent (S00099)', () => {
    const unsent = leg('a', { state: 'ready', timeoutFrom: null, orderType: 'market' });
    expect(plan([unsent, s069], at('14:31:04.819')).cancel).toEqual([]);
    expect(plan([unsent, s069], at('21:00:00')).cancel).toEqual([
      { intentId: 'intent-a', reason: 'not_sent' },
      { intentId: 'intent-b', reason: 'leg_timeout' },
    ]);
  });
});

describe('held order wait reasons (N476)', () => {
  const now = at('14:30:00.200');
  it('names why a price does not release the order', () => {
    expect(collarWaitReason(undefined, now)).toBe('no_price');
    expect(collarWaitReason({ at: '2026-12-01T14:29:59.000Z' }, now)).toBe('price_before_session');
    expect(collarWaitReason({ at: '2026-12-01T14:30:00.312Z' }, now)).toBe('price_after_pass_time');
    expect(collarWaitReason({ at: '2026-12-01T14:30:00.100Z' }, now)).toBeUndefined();
  });

  it('says which price it waited on', () => {
    const r = collarAtRelease({
      snapshot: { last: new Decimal('43.52'), at: '2026-12-01T14:30:00.100Z' },
      sendQuote: { last: new Decimal('43.52'), at: '2026-12-01T14:30:00.492Z' },
      now,
      collarPct: '5',
    });
    expect(r).toEqual({ kind: 'wait', reason: 'price_after_pass_time', on: 'send_attempt' });
  });
});
