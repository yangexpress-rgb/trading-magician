import type { RunHoldings } from '@tm/db';
import { AccountLabel } from '@/components/accounts/account-label';
import { cashChip, coveringText, holdingChip, holdingsLine } from '@/lib/holdings-text';

/**
 * A running or paused run's holdings in a line (Wheel brief v0.5 §11, N410): one chip
 * per holding and the run's cash. With runs on several accounts, each line names its
 * account. The detail is in the strategy's Positions section (N409).
 */
export function HoldingsLine({
  holdings,
  account,
}: {
  holdings: RunHoldings;
  account?: { name: string; mode: 'paper' | 'live' } | undefined;
}) {
  return (
    <p
      className="mt-1 flex flex-wrap items-center gap-1 text-xs"
      aria-label={`Holds: ${holdingsLine(holdings.holdings, holdings.cash)}`}
    >
      {account && (
        <span className="mr-1">
          <AccountLabel name={account.name} mode={account.mode} />
        </span>
      )}
      {holdings.holdings.map((h) => (
        <span
          key={h.instrumentId}
          className="rounded border border-line bg-surface-2 px-1.5 py-0.5 tabular-nums text-content"
          title={[h.words, coveringText(h.coveringCalls)].filter(Boolean).join(' · ')}
        >
          {holdingChip(h)}
        </span>
      ))}
      <span className="rounded border border-line px-1.5 py-0.5 tabular-nums text-ink-muted">
        {cashChip(holdings.cash, holdings.holdings)}
      </span>
    </p>
  );
}
