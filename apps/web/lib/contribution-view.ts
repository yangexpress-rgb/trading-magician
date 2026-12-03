import type { PerformanceSummaryDto } from '@tm/contracts';

/** Performance › Results "Contribution by strategy" as a table or as cards (N548). */
export type ContributionView = 'table' | 'cards';

/** Remembered per browser, separately for a phone and a computer. */
export const CONTRIBUTION_VIEW_KEY = 'tm.performance.contributionView';
export const CONTRIBUTION_VIEW_PHONE_KEY = 'tm.performance.contributionView.phone';

/** The remembered view; nothing remembered means cards on a phone, the table elsewhere. */
export function parseContributionView(
  saved: string | null | undefined,
  phone: boolean,
): ContributionView {
  if (saved === 'table' || saved === 'cards') return saved;
  return phone ? 'cards' : 'table';
}

type Row = PerformanceSummaryDto['byStrategy'][number];

/**
 * Cards sort by Change, highest first, as the running-strategy cards sort by
 * Gain % (N544); rows without a run (no Change) go last.
 */
export function byChangeDesc(a: Row, b: Row): number {
  const ca = a.run?.changePct == null ? -Infinity : Number(a.run.changePct);
  const cb = b.run?.changePct == null ? -Infinity : Number(b.run.changePct);
  if (ca === cb) return 0;
  return cb > ca ? 1 : -1;
}
