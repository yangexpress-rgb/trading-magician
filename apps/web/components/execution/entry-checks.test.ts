import { describe, expect, it } from 'vitest';
import { swapSymbol, tallyLeaves } from './entry-checks';

const leaf = (id: string, measure: string, reading: string, met: boolean) => ({
  id,
  leftId: `${id}-l`,
  measure,
  reading,
  operator: 'lt' as const,
  needed: '10',
  threshold: '10',
  met,
});

describe('entry check tallies (N750)', () => {
  it('shows a market-wide gate once and counts per-stock rules', () => {
    const spy = (met: boolean) => leaf('spy', 'SPY close', '600', met);
    const members = [
      {
        symbol: 'A',
        explain: {
          v: 1 as const,
          truth: false,
          leaves: [spy(false), leaf('rsi', 'RSI(2, 1d) of A', '5', true)],
          anchors: [],
        },
      },
      {
        symbol: 'MSFT',
        explain: {
          v: 1 as const,
          truth: false,
          leaves: [spy(false), leaf('rsi', 'RSI(2, 1d) of MSFT', '40', false)],
          anchors: [],
        },
      },
    ];
    const [gate, rsi] = tallyLeaves(members);
    expect(gate!.shared?.measure).toBe('SPY close');
    expect(rsi!.shared).toBeNull();
    expect(rsi!.measure).toBe('RSI(2, 1d) of the stock');
    expect([rsi!.met, rsi!.notMet, rsi!.unknown]).toEqual([1, 1, 0]);
  });

  it('replaces a one-letter symbol only as a whole word', () => {
    expect(swapSymbol('SMA(5) of A close', 'A', 'the stock')).toBe('SMA(5) of the stock close');
    expect(swapSymbol('BRK.B close', 'BRK.B', 'X')).toBe('X close');
  });
});
