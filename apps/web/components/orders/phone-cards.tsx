'use client';

import { strategyExecutionPath } from '@/lib/execution-tabs';
import type {
  OrderRowDto,
  PositionDto,
  RunDetailKindDto,
  RuntimeSummaryDto,
  ScheduledRowDto,
} from '@tm/contracts';
import { Badge, Button, cx } from '@tm/ui';
import Link from 'next/link';
import { AccountLabel, accountText } from '@/components/accounts/account-label';
import {
  closeAttemptText,
  describeHolding,
  formatPrice,
  ORDER_STATE,
  orderOutcomeText,
  PHASE_LABELS,
  RUNTIME_STATUS,
  runtimeShownStatus,
  SOURCE_LABELS,
} from '@/lib/order-text';
import { ORDER_TYPE_LABELS, SIDE_LABELS } from '@/lib/strategy-text';
import { CycleCounts } from './cycle-counts';
import { RunMoney } from './run-money';
import { StrategyNumberRef, strategyLabel } from './strategy-ref';
import { GainMoney, GainPct } from '@/components/gain';
import { Ticker } from '@/components/ticker/ticker';

/*
 * Execution's lists as cards on a phone (mobile cockpit brief v0.2 §2.4). They
 * mount only when the phone variant matches, in place of the desktop tables,
 * never beside them. Each card leads with what the phone is for: instrument,
 * side, quantity, status, fill price and time, and an order's reason in full.
 */

const card = 'rounded-lg border border-line bg-surface p-3 text-sm';
const label = (map: Record<string, string>, key: string) => map[key] ?? key;

export function OrderCards({
  orders,
  when,
  onOpen,
  onCycle,
}: {
  orders: OrderRowDto[];
  when: (iso: string | null) => string;
  onOpen: (id: string) => void;
  onCycle: (o: OrderRowDto) => void;
}) {
  return (
    <ul aria-label="Orders" className="space-y-2" data-phone>
      {orders.map((o) => {
        const s = ORDER_STATE[o.state];
        const filled = Number(o.filledQuantity) > 0;
        return (
          <li key={o.id} className={card}>
            <div className="flex items-start justify-between gap-2">
              <button
                type="button"
                className="min-h-11 min-w-0 text-left font-semibold break-words underline"
                aria-label={`${o.legLabel} details`}
                onClick={() => onOpen(o.id)}
              >
                {o.legLabel}
              </button>
              <Badge tone={s.tone}>{s.label}</Badge>
            </div>
            <p className="text-content">
              {label(SIDE_LABELS, o.side)}{' '}
              <span className="tabular-nums">
                {filled && o.filledQuantity !== o.quantity
                  ? `${o.filledQuantity} of ${o.quantity}`
                  : o.quantity}
              </span>{' '}
              <Ticker symbol={o.symbol} className="font-semibold" />
              {' · '}
              {label(ORDER_TYPE_LABELS, o.orderType)}
              {o.limitPrice ? ` ${formatPrice(o.limitPrice)}` : ''}
            </p>
            {o.averagePrice !== null && (
              <p className="text-content">
                Filled at <span className="tabular-nums">{formatPrice(o.averagePrice)}</span>
                {o.filledAt && <> · {when(o.filledAt)}</>}
              </p>
            )}
            {!filled && o.submittedAt && (
              <p className="text-ink-muted">Submitted {when(o.submittedAt)}</p>
            )}
            {orderOutcomeText(o, (iso) => when(iso)) !== null ? (
              <p className="mt-1 break-words text-ink-muted">
                {ORDER_STATE[o.state].label} {orderOutcomeText(o, (iso) => when(iso))}
              </p>
            ) : (
              o.reason && <p className="mt-1 break-words text-ink-muted">{o.reason}</p>
            )}
            {o.cancelRequested && o.state !== 'canceled' && (
              <p className="text-xs text-ink-muted">Cancel requested</p>
            )}
            <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-ink-muted">
              <StrategyNumberRef
                strategyId={o.strategyId}
                strategyName={o.strategyName}
                strategyNumber={o.strategyNumber}
              />
              <button type="button" className="min-h-11 underline" onClick={() => onCycle(o)}>
                cycle {o.cycleSeq}
              </button>
              <span>{PHASE_LABELS[o.phase]}</span>
              {o.source !== 'strategy' && <span>({SOURCE_LABELS[o.source].toLowerCase()})</span>}
              <span>{accountText(o.accountName, o.accountMode)}</span>
            </p>
          </li>
        );
      })}
    </ul>
  );
}

export function ScheduledCards({
  rows,
  when,
}: {
  rows: ScheduledRowDto[];
  when: (iso: string | null) => string;
}) {
  return (
    <ul aria-label="Scheduled legs" className="space-y-2" data-phone>
      {rows.map((r) => (
        <li key={r.id} className={card}>
          <p className="font-semibold break-words">{r.legLabel}</p>
          <p className="text-content">
            {r.side ? `${label(SIDE_LABELS, r.side)} ` : ''}
            {r.symbol ? (
              <Ticker symbol={r.symbol} className="font-semibold" />
            ) : (
              <span className="font-semibold">—</span>
            )}{' '}
            · {PHASE_LABELS[r.phase]} · due {when(r.dueAt)}
          </p>
          <p className="mt-1 text-xs text-ink-muted">
            <StrategyNumberRef
              strategyId={r.strategyId}
              strategyName={r.strategyName}
              strategyNumber={r.strategyNumber}
            />{' '}
            cycle {r.cycleSeq}
          </p>
        </li>
      ))}
    </ul>
  );
}

export function PositionCards({
  positions,
  when,
  onClose,
  showAccount = true,
}: {
  positions: PositionDto[];
  when: (iso: string | null) => string;
  /** Without it the cards have no Close button (the Holdings pop-up, N681). */
  onClose?: ((p: PositionDto) => void) | undefined;
  /** Off where every card is on one account already (the Holdings pop-up). */
  showAccount?: boolean;
}) {
  return (
    <ul aria-label="Positions" className="space-y-2" data-phone>
      {positions.map((p) => (
        <li key={`${p.runtimeId}:${p.instrumentId}`} className={card}>
          <div className="flex items-start justify-between gap-2">
            <p className="font-semibold">
              <Ticker symbol={p.symbol} /> ·{' '}
              <span className="tabular-nums">{describeHolding(p.quantity)}</span>
            </p>
            <Badge tone={RUNTIME_STATUS[p.runtimeStatus].tone}>
              {RUNTIME_STATUS[p.runtimeStatus].label}
            </Badge>
          </div>
          <p className="text-content">
            Last price <span className="tabular-nums">{formatPrice(p.lastPrice)}</span> · value{' '}
            <span className="tabular-nums">
              {p.marketValue === null ? '—' : formatPrice(p.marketValue)}
            </span>
          </p>
          <p className="text-content">
            Gain <GainMoney value={p.unrealized} /> · <GainPct value={p.unrealizedPct} />
          </p>
          <p className="text-xs text-ink-muted">
            {p.lastPriceAt
              ? `Price ${when(p.lastPriceAt)}${p.lastPriceStale ? ' (stale)' : ''}`
              : 'No price yet'}
          </p>
          <p className="text-content">
            Avg cost <span className="tabular-nums">{formatPrice(p.averageCost)}</span> · last fill{' '}
            <span className="tabular-nums">{formatPrice(p.lastFillPrice)}</span>
          </p>
          <p className="text-xs text-ink-muted">{when(p.lastFillAt)}</p>
          <p className="mt-1 text-xs">
            <StrategyNumberRef
              strategyId={p.strategyId}
              strategyName={p.strategyName}
              strategyNumber={p.strategyNumber}
            />
          </p>
          {showAccount && (
            <p className="text-xs">
              <AccountLabel name={p.accountName} mode={p.accountMode} />
            </p>
          )}
          {onClose && (
            <div className="mt-2">
              {p.closing ? (
                <span className="text-xs text-ink-muted">Close order working</span>
              ) : p.runtimeStatus === 'stopped' ? (
                <Button variant="danger" className="w-full" onClick={() => onClose(p)}>
                  Close {p.symbol}
                </Button>
              ) : null}
            </div>
          )}
          {/* N827: the last close you asked for, with its outcome, reason and time. */}
          {p.lastClose && (!p.closing || p.lastClose.heldForOpen) && (
            <p className="mt-1 text-xs break-words text-ink-muted">
              {closeAttemptText(p.lastClose, (iso) => when(iso))}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * Strategies in execution as cards on a phone (§2.4), built on the Cards view
 * (N304): tapping a card opens the run's orders, and each cycle figure is its
 * own tap target that opens the orders behind it (no double-click on touch).
 */
export function RunCards({
  runtimes,
  highlight,
  when,
  onOrders,
  onDetail,
}: {
  runtimes: RuntimeSummaryDto[];
  highlight: string | undefined;
  when: (iso: string) => string;
  onOrders: (r: RuntimeSummaryDto) => void;
  onDetail: (r: RuntimeSummaryDto, kind: RunDetailKindDto, column: string) => void;
}) {
  return (
    <ul aria-label="Strategies in execution" className="space-y-2" data-phone>
      {runtimes.map((r) => {
        const s = RUNTIME_STATUS[runtimeShownStatus(r)];
        const isNew = highlight === r.strategyId && r.status !== 'stopped';
        return (
          <li
            key={r.id}
            aria-label={`${strategyLabel(r)}${isNew ? ', just started' : ''}`}
            className={cx(card, 'relative', isNew && 'border-accent ring-2 ring-accent/40')}
          >
            {/* The whole card opens the run's orders; the inner buttons and link sit above it. */}
            <button
              type="button"
              className="absolute inset-0 rounded-lg"
              aria-label={`Show the orders of ${strategyLabel(r)}`}
              onClick={() => onOrders(r)}
            />
            <div className="pointer-events-none relative">
              <Link
                href={strategyExecutionPath(r.strategyId)}
                className="pointer-events-auto block font-semibold break-words underline"
              >
                {strategyLabel(r)}
              </Link>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <Badge tone={s.tone}>{s.label}</Badge>
                {isNew && <Badge tone="info">Just started</Badge>}
                {r.stateLabel && r.status !== 'stopped' && (
                  <span className="text-content">{r.stateLabel}</span>
                )}
              </div>
              <p className="mt-1 text-xs">
                <AccountLabel name={r.accountName} mode={r.accountMode} />
              </p>
              {r.status !== 'stopped' && r.fallbackFeed && (
                <p className="mt-1 text-xs text-warn">
                  Now pricing from the fallback feed {r.fallbackFeed}
                </p>
              )}
              <p className="mt-1 text-ink-muted">
                Started {when(r.startedAt)} ·{' '}
                {r.workingOrders === 1 ? '1 working order' : `${r.workingOrders} working orders`}
              </p>
              <RunMoney run={r} />
              <div className="pointer-events-auto">
                <CycleCounts
                  cycles={r.cycles}
                  allRuns={r.allRuns}
                  onOpen={(kind, column) => onDetail(r, kind, column)}
                  machine={r.machine ? { strategyId: r.strategyId } : undefined}
                />
              </div>
              <div className="pointer-events-auto mt-1 flex gap-2">
                <Button variant="secondary" onClick={() => onOrders(r)}>
                  Orders
                </Button>
              </div>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
