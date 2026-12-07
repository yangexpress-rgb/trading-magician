import { describe, expect, it } from 'vitest';
import { issueWhere } from './issue-where';

/** The save banner names every schema problem in words (N643). */
describe('issueWhere', () => {
  it('names blocks, legs and fields', () => {
    expect(issueWhere('process.blocks.0.exits')).toBe('Block 1, exits');
    expect(issueWhere('entry.orders.1.option.strikeRule.delta')).toBe(
      'Entry leg 2, option, strikeRule, delta',
    );
    expect(issueWhere('exit.orders.0.quantity')).toBe('Exit leg 1, quantity');
    expect(issueWhere('risk.dailyLossLimit')).toBe('risk, dailyLossLimit');
    expect(issueWhere('')).toBe('The strategy');
  });
});
