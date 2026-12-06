import { resolveLimits } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import {
  COMPARED_LIMITS,
  formatPrice,
  limitValue,
  subscriptionNote,
  usageRows,
} from './billing-text';

describe('billing text', () => {
  it('formats prices', () => {
    expect(formatPrice(0, 'USD', 'month')).toBe('Free');
    expect(formatPrice(2000, 'USD', 'month')).toBe('$20 a month');
    expect(formatPrice(1999, 'USD', 'month')).toBe('$19.99 a month');
  });

  it('shows usage against each limit, and flags a full one', () => {
    const limits = resolveLimits({ savedStrategies: 3, activeStrategies: 1, connectedAccounts: 1 });
    const rows = usageRows(limits, {
      savedStrategies: 3,
      activeStrategies: 0,
      backtestRunsPerDay: 0,
      concurrentBacktests: 0,
      connectedAccounts: 2,
    });
    expect(rows.map((r) => [r.label, r.used, r.allowed, r.full])).toEqual([
      ['Saved strategies', 3, 3, true],
      ['Active strategies', 0, 1, false],
      ['Back tests per day', 0, 1, false],
      ['Active trading accounts', 2, 1, true],
    ]);
  });

  it("marks a limit raised by an admin's allowance (N621)", () => {
    const limits = { ...resolveLimits({ backtestRunsPerDay: 100 }), backtestRunsPerDay: 1_000 };
    const usage = {
      savedStrategies: 0,
      activeStrategies: 0,
      backtestRunsPerDay: 100,
      concurrentBacktests: 0,
      connectedAccounts: 0,
    };
    const row = usageRows(limits, usage, ['backtestRunsPerDay']).find(
      (r) => r.key === 'backtestRunsPerDay',
    );
    expect(row).toMatchObject({ used: 100, allowed: 1_000, full: false, admin: true });
    expect(usageRows(limits, usage).every((r) => !r.admin)).toBe(true);
  });

  it('never lists real-money trading', () => {
    expect(COMPARED_LIMITS).not.toContain('realIntegrations');
    expect(limitValue(resolveLimits({ liveData: true }), 'liveData')).toBe('Included');
  });
});

describe('subscription note', () => {
  const base = {
    planName: 'Pro',
    cancelAtPeriodEnd: false,
    periodEnd: 'Nov 6, 2026',
    defaultPlanName: 'Free',
  };
  it('says when the plan renews, ends or needs a new card', () => {
    expect(subscriptionNote({ ...base, status: 'active' })?.text).toBe(
      'Your Pro plan renews on Nov 6, 2026.',
    );
    expect(subscriptionNote({ ...base, status: 'active', cancelAtPeriodEnd: true })?.text).toBe(
      'Your Pro plan ends on Nov 6, 2026, and you move to Free then.',
    );
    expect(subscriptionNote({ ...base, status: 'past_due' })).toMatchObject({ warn: true });
    expect(subscriptionNote({ ...base, status: 'past_due', graceEnd: 'Oct 12, 2026' })?.text).toBe(
      'Your last payment failed. Update your card in Manage billing by Oct 12, 2026 to keep your Pro plan; after that you move to Free and strategies over its limits pause.',
    );
    expect(subscriptionNote({ ...base, status: null })).toBeNull();
    expect(subscriptionNote({ ...base, status: 'canceled' })).toBeNull();
  });
});
