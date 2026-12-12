import { AlpacaRequestBudget, dataBucket } from '@tm/alpaca';
import { describe, expect, it } from 'vitest';
import { screenConcurrency } from '../src/alpaca';

/** Screen requests in flight follow the key's plan (N709, ADR 0196). */
describe('screen concurrency', () => {
  it('keeps the free plan at 3 and lets a paid key run 12 at once', () => {
    const budget = new AlpacaRequestBudget();
    expect(screenConcurrency(budget, 'FREEKEY1')).toBe(3);
    budget.learnLimit(dataBucket('FREEKEY1'), 200);
    expect(screenConcurrency(budget, 'FREEKEY1')).toBe(3);
    budget.learnLimit(dataBucket('PLUSKEY1'), 10_000);
    expect(screenConcurrency(budget, 'PLUSKEY1')).toBe(12);
  });
});
