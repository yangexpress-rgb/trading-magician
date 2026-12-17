import { describe, expect, it } from 'vitest';
import { NDX_PERIODS, SP500_PERIODS, currentSymbolFor } from '../market/membership';
import { ML_SECTOR_HAND, ML_SECTORS, mlSectorNow, mlSectorOn } from './ml-sectors';

describe('ML sectors', () => {
  it('gives every S&P 500 and Nasdaq-100 member since 2016 a sector', () => {
    const missing = new Set<string>();
    for (const p of [...SP500_PERIODS, ...NDX_PERIODS]) {
      if (p.to !== null && p.to < '2016-01-04') continue;
      const symbol = currentSymbolFor(p) ?? p.symbol;
      if (!mlSectorNow(symbol) && !mlSectorNow(p.symbol)) missing.add(p.symbol);
    }
    expect([...missing]).toEqual([]);
  });

  it('lists each hand-made name once, with a known sector', () => {
    const symbols = ML_SECTOR_HAND.map(([s]) => s);
    expect(new Set(symbols).size).toBe(symbols.length);
    for (const [, sector] of ML_SECTOR_HAND) expect(ML_SECTORS).toContain(sector);
  });

  it('follows renames to today’s list', () => {
    expect(mlSectorNow('FB')).toBe('Communication Services');
    expect(mlSectorNow('NOPE')).toBeNull();
  });

  it('undoes the 2018 Communication Services change before its date', () => {
    expect(mlSectorOn('GOOGL', '2018-09-21')).toBe('Information Technology');
    expect(mlSectorOn('GOOGL', '2018-09-24')).toBe('Communication Services');
    expect(mlSectorOn('DIS', '2017-01-03')).toBe('Consumer Discretionary');
    expect(mlSectorOn('CBS', '2017-01-03')).toBe('Consumer Discretionary');
    expect(mlSectorOn('T', '2016-01-04')).toBe('Communication Services');
  });

  it('undoes the 2023 change before its date', () => {
    expect(mlSectorOn('V', '2023-03-16')).toBe('Information Technology');
    expect(mlSectorOn('V', '2023-03-17')).toBe('Financials');
    expect(mlSectorOn('ADP', '2020-01-02')).toBe('Information Technology');
    expect(mlSectorOn('TGT', '2020-01-02')).toBe('Consumer Discretionary');
    expect(mlSectorOn('TGT', '2024-01-02')).toBe('Consumer Staples');
  });
});
