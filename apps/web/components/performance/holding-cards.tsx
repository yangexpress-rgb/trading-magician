'use client';

import { shownDecimal } from '@tm/domain';
import type { AccountHoldingRowDto } from '@tm/contracts';
import { cx } from '@tm/ui';
import { GainMoney, GainPct } from '@/components/gain';
import { Ticker } from '@/components/ticker/ticker';
import { formatMoney } from '@/lib/backtest-text';
import { describeHolding, formatPrice } from '@/lib/order-text';
import { HOLDING_ROW_INTERACTIVE } from './holding-positions';

const card = 'rounded-lg border border-line bg-surface p-3';

/**
 * An account's holdings as phone cards (phone Home, and Performance ›
 * Accounts on a phone, N690): name and value, then quantity at price and the
 * gain. A tap on a card opens its positions (N679); the ticker keeps its own
 * pop-up (N659).
 */
export function HoldingCards({
  rows,
  label,
  onOpen,
}: {
  rows: AccountHoldingRowDto[];
  label: string;
  onOpen: (row: AccountHoldingRowDto) => void;
}) {
  return (
    <ul className="space-y-2" aria-label={label}>
      {rows.map((r) => (
        <li
          key={`${r.instrumentId ?? ''}:${r.symbol}`}
          tabIndex={0}
          aria-label={`${r.words}: show which strategies hold it`}
          className={cx(card, 'cursor-pointer hover:bg-surface-2')}
          onClick={(e) => {
            if ((e.target as HTMLElement).closest(HOLDING_ROW_INTERACTIVE)) return;
            onOpen(r);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && e.target === e.currentTarget) onOpen(r);
          }}
        >
          <p className="flex items-baseline justify-between gap-2">
            <span className="min-w-0 truncate font-medium" title={r.symbol}>
              <Ticker symbol={r.symbol}>{r.words}</Ticker>
            </span>
            <span className="shrink-0 tabular-nums">
              {r.value === null ? '—' : formatMoney(r.value)}
            </span>
          </p>
          <p className="flex items-baseline justify-between gap-2 text-sm">
            <span className="min-w-0 truncate text-ink-muted">
              {describeHolding(r.quantity)}
              {r.price !== null && ` @ ${formatPrice(r.price)}`}
            </span>
            <span className="flex shrink-0 gap-2 tabular-nums">
              <GainMoney value={r.unrealized} />
              <GainPct value={r.unrealizedPct} />
            </span>
          </p>
          {(r.averageCost !== null || r.pctOfEquity !== null) && (
            <p className="flex items-baseline justify-between gap-2 text-xs text-ink-muted">
              <span>{r.averageCost === null ? '' : `Avg cost ${formatPrice(r.averageCost)}`}</span>
              <span>
                {r.pctOfEquity === null ? '' : `${shownDecimal(r.pctOfEquity)}% of account`}
              </span>
            </p>
          )}
          {r.differs && (
            <p className="mt-1 text-xs font-medium text-warn">
              The app&apos;s own fills hold {describeHolding(r.appQuantity)}.
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}
