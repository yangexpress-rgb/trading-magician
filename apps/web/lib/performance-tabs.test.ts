import { describe, expect, it } from 'vitest';
import { accountAlertPath, performanceTabPath } from './performance-tabs';

describe('Performance tabs (N483)', () => {
  it('keeps the account and a live mode, leaving paper out', () => {
    expect(performanceTabPath('results')).toBe('/performance');
    expect(performanceTabPath('accounts', { mode: 'paper' })).toBe('/performance/accounts');
    expect(performanceTabPath('accounts', { accountId: 'a1', mode: 'live' })).toBe(
      '/performance/accounts?account=a1&mode=live',
    );
    expect(performanceTabPath('results', { accountId: 'a1' })).toBe('/performance?account=a1');
  });

  it('sends an account alert to its card on the Accounts tab', () => {
    expect(accountAlertPath('a1')).toBe('/performance/accounts?account=a1#account-a1');
  });
});
