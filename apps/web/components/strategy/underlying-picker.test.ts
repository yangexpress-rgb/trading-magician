import { describe, expect, it } from 'vitest';
import { matchUnderlyings } from './underlying-picker';

const list = [
  { id: '1', symbol: 'A', displayName: 'Agilent Technologies' },
  { id: '2', symbol: 'AAPL', displayName: 'Apple Inc.' },
  { id: '3', symbol: 'SPY', displayName: 'SPDR S&P 500 ETF' },
  { id: '4', symbol: 'SPYM', displayName: 'SPDR Portfolio S&P 500 ETF' },
  { id: '5', symbol: 'GOOGL', displayName: 'Alphabet Inc.' },
  { id: '6', symbol: 'XSP', displayName: null },
];

describe('matchUnderlyings (N885)', () => {
  it('lists every choice when nothing is typed', () => {
    expect(matchUnderlyings(list, '  ').map((c) => c.symbol)).toEqual(list.map((c) => c.symbol));
  });
  it('puts the exact ticker first, then longer tickers that start with it', () => {
    expect(matchUnderlyings(list, 'spy').map((c) => c.symbol)).toEqual(['SPY', 'SPYM']);
  });
  it('then tickers that contain it, then company names', () => {
    expect(matchUnderlyings(list, 'sp').map((c) => c.symbol)).toEqual(['SPY', 'SPYM', 'XSP']);
    expect(matchUnderlyings(list, 'alphabet').map((c) => c.symbol)).toEqual(['GOOGL']);
  });
  it('finds nothing for an unlisted symbol', () => {
    expect(matchUnderlyings(list, 'TSLA')).toEqual([]);
  });
});
