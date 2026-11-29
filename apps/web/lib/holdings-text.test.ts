import { describe, expect, it } from 'vitest';
import { cashChip, coveringText, holdingChip, holdingsLine } from './holdings-text';

describe('holdings words (N410, P1, P3)', () => {
  it('names each holding with its signed quantity, then the cash', () => {
    expect(holdingChip({ short: 'SPY', quantity: '100' })).toBe('SPY ×100');
    expect(holdingChip({ short: 'SPY 743 put', quantity: '-1' })).toBe('SPY 743 put ×−1');
    expect(
      holdingsLine(
        [
          { short: 'SPY', quantity: '100' },
          { short: 'SPY 745 call', quantity: '-1' },
        ],
        '1970',
      ),
    ).toBe('SPY ×100 · SPY 745 call ×−1 · Cash $1,970.00');
  });
  it('a run holding nothing is all cash', () => {
    expect(cashChip('10000', [])).toBe('All cash · $10,000.00');
    expect(holdingsLine([], '25000.5')).toBe('All cash · $25,000.50');
  });
  it('covering shows only while a call is covered (P5)', () => {
    expect(coveringText(0)).toBeNull();
    expect(coveringText(1)).toBe('Covering 1 call');
    expect(coveringText(2)).toBe('Covering 2 calls');
  });
});
