import { describe, expect, it } from 'vitest';
import { strategyTitle } from './strategy-title';

describe('strategyTitle (N444)', () => {
  it('leads with the S number', () => {
    expect(strategyTitle({ labNumber: 'S00069-AD', name: 'QQQ state machine §4 (test)' })).toBe(
      'S00069-AD QQQ state machine §4 (test)',
    );
  });
  it('adds a suffix after the label', () => {
    expect(strategyTitle({ labNumber: 'S00069-AD', name: 'QQQ' }, 'version 1')).toBe(
      'S00069-AD QQQ · version 1',
    );
  });
  it('falls back to the name, then to Strategy', () => {
    expect(strategyTitle({ labNumber: null, name: 'Fixture' })).toBe('Fixture');
    expect(strategyTitle(null)).toBe('Strategy');
  });
});
