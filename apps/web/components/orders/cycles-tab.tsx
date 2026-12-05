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
  const start = (page - 1) * PAGE_SIZE;
  const shown = trades.slice(start, start + PAGE_SIZE);
  return (
    <div className="space-y-3">
      <CycleRecords trades={shown} when={when} prefs={prefs} label="Cycles" />
      <p className="text-xs text-ink-muted">
        One cycle per row, across runs, newest first: Open while anything it opened is held. A date
        range keeps cycles closed in it, or opened in it while still open. Net P/L is after every
        fee, as in Performance; Held counts NYSE trading days, including the day it opened.
      </p>
      <Pager page={page} total={trades.length} noun="cycles" onPage={onPage} />
    </div>
  );
}
