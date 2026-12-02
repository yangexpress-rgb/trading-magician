'use client';

import type { OrderListDto } from '@tm/contracts';
import { Button } from '@tm/ui';
import { useState } from 'react';
import { Sheet } from '@/components/phone/sheet';
import type { ExecutionTab } from '@/lib/execution-tabs';
import {
  AccountButtons,
  ActiveFilters,
  DateRangeButtons,
  ExecutionFilterBar,
  type BarChange,
  type BarState,
  type Chip,
} from './execution-filter-bar';

/**
 * Execution's filters on a phone (mobile cockpit brief v0.2 §2.4): the date
 * presets as one segmented row on Orders, a Filters button that opens a bottom
 * sheet holding the desktop bar's controls one per line, and the active
 * filters as chips. The same address drives it, so links open filtered here too.
 */
export function PhoneExecutionFilters({
  tab,
  state,
  today,
  onChange,
  accounts,
  strategies,
  instruments,
  shownStrategyId,
  counts,
  chips,
  onBack,
}: {
  /** After a drill-in from a run, a visible Back (the installed app has none of its own). */
  onBack?: (() => void) | undefined;
  tab: ExecutionTab;
  state: BarState;
  today: string;
  onChange: (change: BarChange) => void;
  accounts: { id: string; nickname: string; mode: 'paper' | 'live'; on: boolean }[];
  strategies: { id: string; name: string; labNumber: string | null }[];
  instruments: { id: string; symbol: string }[];
  shownStrategyId: string | undefined;
  counts: OrderListDto['counts'] | undefined;
  chips: Chip[];
}) {
  const [open, setOpen] = useState(false);
  // On Orders the date already shows in the presets row, so it is not a chip too.
  const shown = tab === 'orders' ? chips.filter((c) => c.key !== 'date') : chips;
  return (
    <div data-phone className="mb-4 space-y-2">
      {tab === 'orders' && (
        <DateRangeButtons state={state} today={today} onChange={onChange} phoneFull />
      )}
      <div className="flex items-center gap-2">
        {onBack && <Button onClick={onBack}>← Back</Button>}
        <Button aria-haspopup="dialog" onClick={() => setOpen(true)}>
          Filters{shown.length > 0 ? ` (${shown.length})` : ''}
        </Button>
      </div>
      <ActiveFilters chips={shown} onChange={onChange} tab={tab} />
      <Sheet open={open} onClose={() => setOpen(false)} title="Filters">
        <div className="space-y-4 pb-2">
          <AccountButtons accounts={accounts} value={state.filters.accountId} onChange={onChange} />
          <ExecutionFilterBar
            tab={tab}
            state={state}
            onChange={onChange}
            strategies={strategies}
            instruments={instruments}
            shownStrategyId={shownStrategyId}
            counts={counts}
            chips={chips}
            inSheet
          />
          <Button variant="primary" className="w-full" onClick={() => setOpen(false)}>
            Show results
          </Button>
        </div>
      </Sheet>
    </div>
  );
}
