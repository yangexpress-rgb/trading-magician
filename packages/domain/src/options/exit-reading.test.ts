import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { blockExitDue, setPosition } from '../strategy/process-run';
import { CLOSE_TRIES_PER_SESSION, closeTriesSpent, unfilledCloseTries } from './close-tries';
import { readExitQuotes } from './exit-reading';

/**
 * N668 (Yong's pick B, Dec 9 2026): S00085-ED's 9:30:42 check. A $0.71 credit;
 * the 58 put 1.80 / 2.08 (mid 1.94), the 55 put 1.35 / 2.00 (mid 1.675, ~39%
 * wide). At the mids the set cost $0.265 to close: 63% captured, so a 50% target
 * fired. At the touch it costs $0.73: nothing captured, no exit.
 */
const now = new Date('2026-12-09T14:30:42Z');
const at = (sec: number) => new Date(now.getTime() - sec * 1000).toISOString();
const legs = (age55 = 2) => [
  {
    sign: -1 as const,
    openPrice: '1.99',
    quote: { symbol: 'S', bid: '1.80', ask: '2.08', at: at(1) },
    words: 'EEM 58 put',
  },
  {
    sign: 1 as const,
    openPrice: '1.28',
    quote: { symbol: 'L', bid: '1.35', ask: '2.00', at: at(age55) },
    words: 'EEM 55 put',
  },
];
const exits = [{ kind: 'optionTarget' as const, id: 't', pct: '50' }];

function judge(ls: ReturnType<typeof legs>) {
  const r = readExitQuotes(ls, now);
  const mid = setPosition(ls.map((l, i) => ({ ...l, priceNow: r.mids[i] })));
  const touch = setPosition(ls.map((l, i) => ({ ...l, priceNow: r.touches[i] })));
  const hit = blockExitDue({
    exits,
    side: mid.side,
    openPrice: mid.openPrice,
    priceNow: mid.priceNow,
    targetPriceNow: touch.priceNow,
    expiry: '2027-01-08',
    today: '2026-12-09',
  });
  return { r, mid, touch, hit };
}

describe('options exit reading (N668)', () => {
  it('judges the profit target at the touch: S00085 at 9:30:42 does not fire', () => {
    const { r, mid, touch, hit } = judge(legs());
    expect(r.gate).toBeUndefined();
    expect(mid.openPrice.toString()).toBe('0.71');
    expect(mid.priceNow?.toString()).toBe('0.265');
    expect(touch.priceNow?.toString()).toBe('0.73');
    expect(hit).toBeUndefined();
    expect(r.lines[1]).toBe(
      'EEM 55 put (long): bid 1.35 · ask 2.00 · mid 1.675 · spread 38.8% · 2 s old',
    );
  });

  it('the mid alone would have fired it (the Dec 9 defect)', () => {
    const { mid } = judge(legs());
    const hit = blockExitDue({
      exits,
      side: mid.side,
      openPrice: mid.openPrice,
      priceNow: mid.priceNow,
      expiry: '2027-01-08',
      today: '2026-12-09',
    });
    expect(hit).toEqual({ kind: 'optionTarget', pct: '50' });
  });

  it('judges nothing while a leg has no current two-sided quote', () => {
    const { r, mid, touch, hit } = judge(legs(67));
    expect(r.gate).toBe('EEM 55 put: its quote was 67 seconds old (the limit is 60)');
    expect(mid.priceNow).toBeUndefined();
    expect(touch.priceNow).toBeUndefined();
    expect(hit).toBeUndefined();
  });

  it('fires at the touch once closing really captures the target', () => {
    const ls = legs();
    ls[0]!.quote = { symbol: 'S', bid: '0.40', ask: '0.45', at: at(1) };
    ls[1]!.quote = { symbol: 'L', bid: '0.15', ask: '0.20', at: at(1) };
    const { touch, hit } = judge(ls);
    // Buy back at 0.45, sell the wing at 0.15: 0.30 against 0.71, 57.7% captured.
    expect(touch.priceNow?.toString()).toBe('0.3');
    expect(hit).toEqual({ kind: 'optionTarget', pct: '50' });
  });
});

describe('close tries a session (N667)', () => {
  const leg = (state: 'canceled' | 'filled' | 'submitted', placed: string, filled = '0') => ({
    phase: 'flatten',
    instrumentId: 'i1',
    state,
    filled: new Decimal(filled),
    placedAt: Date.parse(placed),
  });
  it('counts only this session’s ended, unfilled closes of the contract', () => {
    const legs = [
      leg('canceled', '2026-12-08T15:00:00Z'),
      leg('canceled', '2026-12-09T14:36:17Z'),
      leg('canceled', '2026-12-09T14:38:32Z'),
      leg('filled', '2026-12-09T14:40:00Z', '1'),
      leg('submitted', '2026-12-09T14:42:00Z'),
    ];
    expect(unfilledCloseTries(legs, 'i1', now)).toBe(2);
    expect(unfilledCloseTries(legs, 'other', now)).toBe(0);
    expect(closeTriesSpent(2)).toBe(false);
    expect(closeTriesSpent(CLOSE_TRIES_PER_SESSION)).toBe(true);
  });
});
