'use client';

import type { PositionDto, ScheduledRowDto } from '@tm/contracts';
import { Badge, Button } from '@tm/ui';
import Link from 'next/link';
import { accountTail, accountText } from '@/components/accounts/account-label';
import { GainMoney, GainPct } from '@/components/gain';
import type { ListColumn } from '@/lib/list-table';
import {
  closeAttemptText,
  describeHolding,
  formatPrice,
  PHASE_LABELS,
  RUNTIME_STATUS,
} from '@/lib/order-text';
import { SIDE_LABELS } from '@/lib/strategy-text';
import { StrategyRef, strategyLabel } from './strategy-ref';
import { Ticker } from '@/components/ticker/ticker';
import { strategyExecutionPath } from '@/lib/execution-tabs';

const num = (v: string | number | null) => (v === null ? null : Number(v));
const sideText = (side: string) => SIDE_LABELS[side as keyof typeof SIDE_LABELS] ?? side;

/** Execution › Positions (N596): one row per strategy run and instrument. */
export function positionColumns({
  when,
  onClose,
}: {
  when: (iso: string | null) => string;
  onClose: (p: PositionDto) => void;
}): ListColumn<PositionDto>[] {
  return [
    {
      // The strategy's S number in its own column (N516).
      id: 'number',
      label: 'Number',
      cellClassName: 'whitespace-nowrap',
      sortValue: (p) => p.strategyNumber ?? '',
      filter: { kind: 'values', value: (p) => p.strategyNumber },
      cell: (p) =>
        // The number opens the strategy's execution page (N615, N674); its name opens Strategy Lab.
        p.strategyNumber && p.strategyId ? (
          <Link
            href={strategyExecutionPath(p.strategyId)}
            title={`${p.strategyNumber}: positions, cycles and results`}
            className="font-mono text-xs underline"
          >
            {p.strategyNumber}
          </Link>
        ) : p.strategyNumber ? (
          <span className="font-mono text-xs">{p.strategyNumber}</span>
        ) : (
          <span className="text-ink-muted">—</span>
        ),
    },
    {
      // One line, "..." past the width; the whole name on hover (N516).
      id: 'strategy',
      label: 'Strategy',
      width: 224,
      sortValue: (p) => p.strategyName,
      filter: { kind: 'values', value: (p) => p.strategyName },
      cell: (p) =>
        p.strategyId ? (
          <Link
            href={`/strategy-lab/${p.strategyId}`}
            className="underline"
            title={strategyLabel(p)}
          >
            {p.strategyName}
          </Link>
        ) : (
          <span title={strategyLabel(p)}>{p.strategyName}</span>
        ),
    },
    {
      id: 'instrument',
      label: 'Instrument',
      cellClassName: 'whitespace-nowrap',
      sortValue: (p) => p.symbol,
      filter: { kind: 'values', value: (p) => p.symbol },
      cell: (p) => <Ticker symbol={p.symbol} />,
    },
    {
      id: 'position',
      label: 'Position',
      numeric: true,
      sortValue: (p) => Number(p.quantity),
      filter: { kind: 'number', value: (p) => Number(p.quantity) },
      cell: (p) => describeHolding(p.quantity),
    },
    {
      id: 'averageCost',
      label: 'Avg cost',
      numeric: true,
      sortValue: (p) => num(p.averageCost),
      filter: { kind: 'number', value: (p) => num(p.averageCost) },
      cell: (p) => formatPrice(p.averageCost),
    },
    {
      id: 'lastPrice',
      label: 'Last price',
      numeric: true,
      sortValue: (p) => num(p.lastPrice),
      filter: { kind: 'number', value: (p) => num(p.lastPrice) },
      cell: (p) => (
        <span
          title={
            p.lastPriceAt
              ? `Price ${when(p.lastPriceAt)}${p.lastPriceStale ? ', older than the stale limit' : ''}`
              : 'No price yet'
          }
        >
          {formatPrice(p.lastPrice)}
          {p.lastPriceStale ? (
            // An old price says so, with when it is from (N650).
            <span className="text-xs text-ink-muted"> (stale, {when(p.lastPriceAt)})</span>
          ) : null}
        </span>
      ),
    },
    {
      id: 'marketValue',
      label: 'Market value',
      numeric: true,
      sortValue: (p) => num(p.marketValue),
      filter: { kind: 'number', value: (p) => num(p.marketValue) },
      cell: (p) => (p.marketValue === null ? '—' : formatPrice(p.marketValue)),
    },
    {
      // Gain or loss on what was paid (N515).
      id: 'gain',
      label: 'Gain $',
      numeric: true,
      sortValue: (p) => num(p.unrealized),
      filter: { kind: 'number', value: (p) => num(p.unrealized), pnl: true },
      cell: (p) => <GainMoney value={p.unrealized} />,
    },
    {
      id: 'gainPct',
      label: 'Gain %',
      numeric: true,
      sortValue: (p) => num(p.unrealizedPct),
      filter: { kind: 'number', value: (p) => num(p.unrealizedPct), pnl: true },
      cell: (p) => <GainPct value={p.unrealizedPct} />,
    },
    {
      id: 'lastFill',
      label: 'Last fill',
      numeric: true,
      sortValue: (p) => Date.parse(p.lastFillAt),
      cell: (p) => <span title={when(p.lastFillAt)}>{formatPrice(p.lastFillPrice)}</span>,
    },
    {
      // One line, last 4 of the account number, as on Orders (N492, N516).
      id: 'account',
      label: 'Account',
      sortValue: (p) => p.accountName,
      filter: { kind: 'values', value: (p) => p.accountName },
      cell: (p) => (
        <span className="whitespace-nowrap" title={accountText(p.accountName, p.accountMode)}>
          {accountTail(p.accountName)}
        </span>
      ),
    },
    {
      id: 'status',
      label: 'Strategy status',
      sortValue: (p) => RUNTIME_STATUS[p.runtimeStatus].label,
      filter: { kind: 'values', value: (p) => RUNTIME_STATUS[p.runtimeStatus].label },
      cell: (p) => (
        <Badge tone={RUNTIME_STATUS[p.runtimeStatus].tone}>
          {RUNTIME_STATUS[p.runtimeStatus].label}
        </Badge>
      ),
    },
    {
      id: 'actions',
      label: 'Actions',
      header: <span className="sr-only">Actions</span>,
      cell: (p) => (
        <>
          {p.closing ? (
            <span className="text-xs text-ink-muted">Close order working</span>
          ) : p.runtimeStatus === 'stopped' ? (
            <Button size="sm" variant="danger" onClick={() => onClose(p)}>
              Close {p.symbol}
            </Button>
          ) : null}
          {/* N827: the last close you asked for, with its outcome, reason and time. */}
          {p.lastClose && (!p.closing || p.lastClose.heldForOpen) && (
            <p className="mt-1 max-w-xs text-xs break-words text-ink-muted">
              {closeAttemptText(p.lastClose, (iso) => when(iso))}
            </p>
          )}
        </>
      ),
    },
  ];
}

/** Orders › Waiting on timing (N596): legs not yet sent. */
export function scheduledColumns(
  when: (iso: string | null) => string,
): ListColumn<ScheduledRowDto>[] {
  return [
    {
      id: 'leg',
      label: 'Leg',
      cellClassName: 'font-medium',
      sortValue: (r) => r.legLabel,
      filter: { kind: 'values', value: (r) => r.legLabel },
      cell: (r) => r.legLabel,
    },
    {
      id: 'strategy',
      label: 'Strategy',
      sortValue: (r) => r.strategyNumber ?? r.strategyName,
      filter: { kind: 'values', value: (r) => r.strategyName },
      cell: (r) => (
        <>
          <StrategyRef
            strategyId={r.strategyId}
            strategyName={r.strategyName}
            strategyNumber={r.strategyNumber}
          />{' '}
          <span className="text-xs text-ink-muted">cycle {r.cycleSeq}</span>
        </>
      ),
    },
    {
      id: 'phase',
      label: 'Phase',
      sortValue: (r) => PHASE_LABELS[r.phase],
      filter: { kind: 'values', value: (r) => PHASE_LABELS[r.phase] },
      cell: (r) => PHASE_LABELS[r.phase],
    },
    {
      id: 'instrument',
      label: 'Instrument',
      sortValue: (r) => r.symbol,
      filter: { kind: 'values', value: (r) => r.symbol },
      cell: (r) => (r.symbol ? <Ticker symbol={r.symbol} /> : '—'),
    },
    {
      id: 'side',
      label: 'Side',
      sortValue: (r) => (r.side ? sideText(r.side) : null),
      filter: { kind: 'values', value: (r) => (r.side ? sideText(r.side) : null) },
      cell: (r) => (r.side ? sideText(r.side) : '—'),
    },
    {
      id: 'due',
      label: 'Due',
      cellClassName: 'whitespace-nowrap',
      sortValue: (r) => Date.parse(r.dueAt),
      cell: (r) => when(r.dueAt),
    },
  ];
}
