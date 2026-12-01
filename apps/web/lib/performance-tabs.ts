/**
 * Performance's tabs (N483): Results (the reports from reconciled fills) and
 * Accounts (account monitoring, N468), each on its own route.
 */
export const PERFORMANCE_TABS = [
  { id: 'results', label: 'Results', href: '/performance' },
  { id: 'accounts', label: 'Accounts', href: '/performance/accounts' },
] as const;
export type PerformanceTab = (typeof PERFORMANCE_TABS)[number]['id'];

/** A tab's address, keeping the chosen account and mode (paper is the default, so left out). */
export function performanceTabPath(
  tab: PerformanceTab,
  keep: { accountId?: string | undefined; mode?: 'paper' | 'live' } = {},
): string {
  const href = tab === 'accounts' ? '/performance/accounts' : '/performance';
  const params = new URLSearchParams();
  if (keep.accountId) params.set('account', keep.accountId);
  if (keep.mode === 'live') params.set('mode', 'live');
  const qs = params.toString();
  return qs ? `${href}?${qs}` : href;
}

/** Where an account alert links: that account on the Accounts tab. */
export function accountAlertPath(accountId: string): string {
  return `${performanceTabPath('accounts', { accountId })}#account-${accountId}`;
}
