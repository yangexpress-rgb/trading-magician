import { describe, expect, it } from 'vitest';
import { intradayBarAsServed } from './intraday-price';
import type { AlpacaBar } from './types';

const bar = (o: number, h: number, l: number, c: number, vw = c): AlpacaBar => ({
  c,
  h,
  l,
  n: 5,
  o,
  t: '2026-06-24T17:20:00Z',
  v: 100,
  vw,
});

describe('intraday bars as Alpaca serves them (N836)', () => {
  // SPY, 2026-06-24 13:20 New York, before two dividends: raw, and what Alpaca answered.
  const raw = bar(733.81, 733.82, 733.04, 733.13);
  const served = bar(729.61, 729.62, 728.85, 728.94);
  const factor = 0.99428215;

  it('gives raw × factor and Alpaca’s own bar the same prices', () => {
    const times = (x: number) => x * factor;
    const computed = bar(times(raw.o), times(raw.h), times(raw.l), times(raw.c));
    expect(intradayBarAsServed(computed, raw)).toEqual(served);
    expect(intradayBarAsServed(served, raw)).toEqual(served);
  });

  it('leaves a bar no event changes alone, fractions of a cent included', () => {
    const later = bar(728.5101, 730.675, 728.485, 730.675, 729.123456);
    expect(intradayBarAsServed(later, later)).toEqual(later);
  });

  it('keeps the key order the data version digests', () => {
    expect(JSON.stringify(intradayBarAsServed(served, raw))).toBe(JSON.stringify(served));
  });
});
