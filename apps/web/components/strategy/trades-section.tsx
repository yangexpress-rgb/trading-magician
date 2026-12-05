'use client';

import type { PerformanceTradeDto } from '@tm/contracts';
import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import Link from 'next/link';
import { CycleRecords } from '@/components/cycles/cycle-records';
import { OptionsReviewStrip } from '@/components/cycles/options-review';
import { optionsReviews } from '@/lib/options-review';
import { CollapsibleSection } from '@/components/strategy/page-sections';

/** The strategy page's Trades list id for saved layouts. */
export const STRATEGY_TRADES_LIST = 'strategy.trades';

/**
 * The strategy's live cycles across all its runs, one record each
 * (cycle-records brief v0.2 §3.3): what was traded, entry, exit, days held,
 * net P/L, return and how it ended. The same records as Performance › Trades
 * for this strategy; Execution's Completed dialog stays per run.
 */
export function StrategyTradesSection({
  strategyId,
  trades,
  prefs,
}: {
  strategyId: string;
  trades: PerformanceTradeDto[];
  prefs: DisplayPreferences;
}) {
  if (trades.length === 0) return null;
  const when = (iso: string | null) =>
    iso
      ? formatDateTime(iso, prefs, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        })
      : '—';
  const closed = trades.filter((t) => t.closedAt !== null).length;
  // §4.5: an options strategy's review strip, over the same records.
  const [review] = optionsReviews(trades);
  return (
    <CollapsibleSection id="trades" title="Trades" className="mb-6">
      <p className="text-sm text-ink-muted">
        {trades.length.toLocaleString('en-US')} {trades.length === 1 ? 'cycle' : 'cycles'} across
        this strategy&apos;s runs, {closed.toLocaleString('en-US')} closed. Net P/L is after every
        fee, as in{' '}
        <Link className="underline" href={`/performance?strategy=${strategyId}`}>
          Performance
        </Link>
        ; Held counts NYSE trading days, including the day it opened.
      </p>
      {review && <OptionsReviewStrip review={review} />}
      {/* Layouts reach the strategy page's Trades (list layouts brief v0.2 §7 rollout, N595):
      its own list, so a layout here doesn't change Execution › Cycles. */}
      <CycleRecords
        trades={trades}
        when={when}
        prefs={prefs}
        label="Trades"
        showStrategy={false}
        columnTools
        rememberAs={STRATEGY_TRADES_LIST}
        layoutList={STRATEGY_TRADES_LIST}
      />
    </CollapsibleSection>
  );
}
