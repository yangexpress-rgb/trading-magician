import { describe, expect, it } from 'vitest';
import { sortByStrategyNumberDesc } from './strategy-order';

describe('sortByStrategyNumberDesc', () => {
  it('lists the highest S number first and unnumbered strategies last', () => {
    const sorted = sortByStrategyNumberDesc([
      { labNumber: 'S00068-ED', name: 'PROBE P1' },
      { labNumber: null, name: 'Zeta' },
      { labNumber: 'S00101-SD', name: 'PutWrite CSP' },
      { labNumber: null, name: 'Alpha' },
      { labNumber: 'S00007-EM', name: 'Tactical' },
    ]);
    expect(sorted.map((s) => s.labNumber ?? s.name)).toEqual([
      'S00101-SD',
      'S00068-ED',
      'S00007-EM',
      'Alpha',
      'Zeta',
    ]);
  });
});
