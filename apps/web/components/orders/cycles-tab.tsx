'use client';

import { Alert, EmptyState, OrdersIcon } from '@tm/ui';
import type { DisplayPreferences } from '@tm/domain';
import { CycleRecords } from '@/components/cycles/cycle-records';
import { PAGE_SIZE, Pager } from '@/components/list/pager';
import { useCycleTrades, type CycleTradesAsk } from './use-orders';

/**
 * Execution › Cycles (cycle-records brief v0.2 §3.3): one record per cycle,
 * Entry to Exit, on the shared filter bar (type, strategy, account, dates).
 * The records are Performance's trades for the same filters, so every figure
 * matches there; newest first, 50 to a page.
 */
export function CyclesTab({
  ask,
  version,
  page,
  onPage,
  when,
  prefs,
}: {
  ask: CycleTradesAsk;
  version: number;
  page: number;
  onPage: (page: number) => void;
  when: (iso: string | null) => string;
  prefs: DisplayPreferences;
}) {
  const { trades, current, error } = useCycleTrades(ask, version);
  if (error) return <Alert>{error}</Alert>;
  if (!trades || !current) return <p className="text-sm text-ink-muted">Loading cycles…</p>;
  if (trades.length === 0)
    return (
      <EmptyState icon={<OrdersIcon />} title="No cycles">
        No cycle matches these filters. A cycle shows here once its Entry has filled.
      </EmptyState>
    );
  return (
    <div className="space-y-3">
      {/* Every cycle goes to the table, which sorts them all and then shows this page. */}
      <CycleRecords
        trades={trades}
        when={when}
        prefs={prefs}
        label="Cycles"
        page={page}
        pageSize={PAGE_SIZE}
      />
      <p className="text-xs text-ink-muted">
        One cycle per row, across runs, newest first: Open while anything it opened is held. A date
        range keeps cycles closed in it, or opened in it while still open. Net P/L is after every
        fee, as in Performance; Held counts NYSE trading days, including the day it opened.
      </p>
      <Pager page={page} total={trades.length} noun="cycles" onPage={onPage} />
    </div>
  );
}
