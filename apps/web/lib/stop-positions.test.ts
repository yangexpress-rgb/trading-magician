import type { PositionDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import { holdingText, stopPositions } from './stop-positions';

const pos = (over: Partial<PositionDto>): PositionDto =>
  ({
    runtimeId: 'r1',
    instrumentId: 'i1',
    accountId: 'a1',
    accountName: 'Options ••••5899',
    symbol: 'SPY261231P00686000',
    quantity: '-1',
    ...over,
  }) as PositionDto;

describe('holdingText (N828)', () => {
  it('names a sold option with side, count, strike, right and expiry', () => {
    expect(holdingText('SPY261231P00686000', '-1')).toBe('Short 1 × SPY 686P exp Dec 31, 2026');
    expect(holdingText('XLF270108C00055500', '2')).toBe('Long 2 × XLF 55.5C exp Jan 8, 2027');
  });
  it('names a stock holding', () => {
    expect(holdingText('AAPL', '20')).toBe('Long 20 × AAPL');
    expect(holdingText('AAPL', '-5')).toBe('Short 5 × AAPL');
  });
});

describe('stopPositions (N828)', () => {
  it('is null when the runs being stopped hold nothing', () => {
    expect(stopPositions([], ['r1'])).toBeNull();
    expect(stopPositions([pos({ quantity: '0' })], ['r1'])).toBeNull();
    expect(stopPositions([pos({ runtimeId: 'other' })], ['r1'])).toBeNull();
  });
  it('offers buy back to close for one sold option', () => {
    const s = stopPositions([pos({})], ['r1'])!;
    expect(s.holdings.map((h) => h.text)).toEqual(['Short 1 × SPY 686P exp Dec 31, 2026']);
    expect(s.closeLabel).toBe('Buy back to close now');
    expect(s.anySoldOption).toBe(true);
    expect(s.severalAccounts).toBe(false);
    expect(s.anyOption).toBe(true);
    expect(stopPositions([pos({ symbol: 'AAPL', quantity: '20' })], ['r1'])!.anyOption).toBe(false);
  });
  it('words the close for long, short stock and mixed holdings', () => {
    expect(stopPositions([pos({ symbol: 'AAPL', quantity: '20' })], ['r1'])!.closeLabel).toBe(
      'Sell to close now',
    );
    expect(stopPositions([pos({ symbol: 'AAPL', quantity: '-20' })], ['r1'])!.closeLabel).toBe(
      'Buy to cover now',
    );
    const mixed = stopPositions(
      [pos({}), pos({ instrumentId: 'i2', symbol: 'SPY', quantity: '100' })],
      ['r1'],
    )!;
    expect(mixed.closeLabel).toBe('Close all 2 now: buy back the short ones, sell the long ones');
    const two = stopPositions(
      [pos({}), pos({ instrumentId: 'i2', symbol: 'SPY261231P00680000' })],
      ['r1'],
    )!;
    expect(two.closeLabel).toBe('Buy back to close all 2 now');
  });
  it('marks several accounts when stopping every run', () => {
    const s = stopPositions(
      [pos({}), pos({ runtimeId: 'r2', accountId: 'a2', symbol: 'SPY', quantity: '1' })],
      ['r1', 'r2'],
    )!;
    expect(s.severalAccounts).toBe(true);
    expect(s.holdings).toHaveLength(2);
  });
});
