import { describe, expect, it } from 'vitest';
import { OPTION_SEED_SYMBOLS } from './signals';

describe('options seed list (N50, N481)', () => {
  it('records SPYM so a Wheel can run on a $10,000 book', () => {
    expect(OPTION_SEED_SYMBOLS).toContain('SPYM');
  });

  it('lists each symbol once', () => {
    expect(new Set(OPTION_SEED_SYMBOLS).size).toBe(OPTION_SEED_SYMBOLS.length);
  });
});
