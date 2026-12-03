import { describe, expect, it } from 'vitest';
import { withCooldown, type BreakoutEvent } from './flow';

const e = (instrumentId: string, idx: number): BreakoutEvent => ({
  instrumentId,
  asOf: `d${idx}`,
  abnormal: null,
  close: null,
  idx,
});

describe('breakout cooldown (brief v0.2 §7.1)', () => {
  it('drops events within the next 10 stored trading days of the last kept one, per instrument', () => {
    const kept = withCooldown([
      e('A', 1),
      e('A', 2),
      e('A', 11),
      e('A', 12),
      e('A', 22),
      e('A', 23),
      e('B', 3),
    ]);
    expect(kept.map((k) => `${k.instrumentId}${k.idx}`)).toEqual(['A1', 'A12', 'A23', 'B3']);
  });
});
