import { describe, expect, it } from 'vitest';
import {
  lookbackBefore,
  massTestDefaultEnd,
  massTestLengths,
  massTestPeriods,
  MASS_TEST_DEFAULTS,
} from './mass-test';

describe('Mass Test periods (N995)', () => {
  it('ends on Dec 31 of last year by default', () => {
    expect(massTestDefaultEnd('2027-01-01')).toBe('2026-12-31');
    expect(massTestDefaultEnd('2027-12-31')).toBe('2026-12-31');
  });

  it('opens with Yong’s defaults by bar size', () => {
    expect(MASS_TEST_DEFAULTS['1d']).toEqual({ runs: 5, each: '1y' });
    expect(MASS_TEST_DEFAULTS['1h']).toEqual({ runs: 5, each: '1y' });
    expect(MASS_TEST_DEFAULTS['5m']).toEqual({ runs: 6, each: '6m' });
    expect(MASS_TEST_DEFAULTS['1m']).toEqual({ runs: 8, each: '3m' });
  });

  it('gives calendar years back to back', () => {
    expect(massTestPeriods('2026-12-31', '1y', 5)).toEqual([
      { run: 1, from: '2026-01-01', to: '2026-12-31', shortened: false },
      { run: 2, from: '2025-01-01', to: '2025-12-31', shortened: false },
      { run: 3, from: '2024-01-01', to: '2024-12-31', shortened: false },
      { run: 4, from: '2023-01-01', to: '2023-12-31', shortened: false },
      { run: 5, from: '2022-01-01', to: '2022-12-31', shortened: false },
    ]);
  });

  it('gives calendar halves and quarters from a year end', () => {
    expect(massTestPeriods('2026-12-31', '6m', 3).map((p) => [p.from, p.to])).toEqual([
      ['2026-07-01', '2026-12-31'],
      ['2026-01-01', '2026-06-30'],
      ['2025-07-01', '2025-12-31'],
    ]);
    expect(massTestPeriods('2026-12-31', '3m', 8).map((p) => [p.from, p.to])).toEqual([
      ['2026-10-01', '2026-12-31'],
      ['2026-07-01', '2026-09-30'],
      ['2026-04-01', '2026-06-30'],
      ['2026-01-01', '2026-03-31'],
      ['2025-10-01', '2025-12-31'],
      ['2025-07-01', '2025-09-30'],
      ['2025-04-01', '2025-06-30'],
      ['2025-01-01', '2025-03-31'],
    ]);
  });

  it('never counts a day twice from a mid-month end', () => {
    const periods = massTestPeriods('2026-08-15', '1m', 4);
    for (let i = 1; i < periods.length; i++) {
      const later = periods[i - 1]!;
      const earlier = periods[i]!;
      expect(new Date(earlier.to).getTime() + 86_400_000).toBe(new Date(later.from).getTime());
    }
  });

  it('cuts a period at the feed’s first day and leaves out one wholly before it', () => {
    const periods = massTestPeriods('2017-12-31', '1y', 4);
    expect(periods).toEqual([
      { run: 1, from: '2017-01-01', to: '2017-12-31', shortened: false },
      { run: 2, from: '2016-01-04', to: '2016-12-31', shortened: true },
    ]);
  });

  it('keeps month ends on month ends', () => {
    expect(lookbackBefore('2026-06-30', '6m', 1)).toBe('2025-12-31');
    expect(lookbackBefore('2026-03-31', '1m', 1)).toBe('2026-02-28');
    expect(lookbackBefore('2026-02-28', '1m', 1)).toBe('2026-01-31');
    expect(lookbackBefore('2026-03-15', '1m', 1)).toBe('2026-02-15');
  });

  it('offers only lengths one run of the bars may cover', () => {
    expect(massTestLengths('2026-12-31', '5m').at(-1)).toBe('6m');
    expect(massTestLengths('2026-12-31', '1m').at(-1)).toBe('1y');
    expect(massTestLengths('2026-12-31', '1h').at(-1)).toBe('3y');
  });
});
