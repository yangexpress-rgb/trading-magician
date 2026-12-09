import { describe, expect, it } from 'vitest';
import { tickerOf } from './ticker';

describe('the ticker a symbol opens (N659)', () => {
  it('opens a stock or ETF on itself', () => {
    expect(tickerOf('NVDA')).toBe('NVDA');
    expect(tickerOf(' sqqq ')).toBe('SQQQ');
    expect(tickerOf('BRK.B')).toBe('BRK.B');
    expect(tickerOf('BRK/B')).toBe('BRK.B');
  });

  it('opens an option contract on its underlying', () => {
    expect(tickerOf('XLF270108P00055000')).toBe('XLF');
    expect(tickerOf('SPYM261218C00070000')).toBe('SPYM');
  });

  it('opens nothing for demo instruments or text that is not a ticker', () => {
    expect(tickerOf('DEMO-IDX')).toBeNull();
    expect(tickerOf('')).toBeNull();
    expect(tickerOf(null)).toBeNull();
    expect(tickerOf('S&P 500')).toBeNull();
  });
});
