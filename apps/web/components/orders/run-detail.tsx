'use client';

import type {
  RunDetailCycleDto,
  RunDetailDto,
  RunDetailKindDto,
  RuntimeSummaryDto,
} from '@tm/contracts';
import { Alert, Badge, Button, cx, Dialog, Table, Td, Th, type Tone } from '@tm/ui';
import { useEffect, useState } from 'react';
import { apiClient } from '@/lib/api-client';
import { formatMoney, formatPct, formatSignedMoney } from '@/lib/backtest-text';
import { formatPrice, ORDER_STATE, PHASE_LABELS } from '@/lib/order-text';
import { signTone } from '@/lib/sign-tone';
import { ORDER_TYPE_LABELS, SIDE_LABELS } from '@/lib/strategy-text';
import { OrderPriceCells, OrderPriceHeads } from './order-prices';
import { strategyLabel } from './strategy-ref';
import { usePhone } from '@/lib/phone';
import { Ticker } from '@/components/ticker/ticker';

/** A figure on Strategies in execution that was double-clicked (N305). */
export interface RunDetailRequest {
  runtime: RuntimeSummaryDto;
  kind: RunDetailKindDto;
  /** The column the figure sits in, such as "Realized P/L". */
  column: string;
}

const KIND_TITLE: Record<RunDetailKindDto, string> = {
  working: 'Working orders',
  completed: 'Completed cycles',
  active: 'Active cycles',
  rejected: 'Rejected cycles',
  entering: 'Entering cycles',
  completed_today: 'Cycles completed today',
  rejected_today: 'Cycles rejected today',
  today: "Today's return cycles",
  all_completed: 'Completed cycles, all runs',
  all_rejected: 'Rejected cycles, all runs',
};

const KIND_DESCRIPTION: Record<RunDetailKindDto, string> = {
  working: 'Orders of this run still working at the broker, with the cycle each belongs to.',
  completed:
    'Every order of the cycles whose lots have all closed (they make up Completed, Realized P/L and Win rate). P/L is net of every fee, as Performance has it.',
  active: 'Every order of the cycles whose Entry filled and whose position is open or exiting.',
  rejected:
    'Every order of the cycles that ended with nothing filled: refused by a risk limit, rejected, canceled or expired.',
  entering: 'Every order of the cycles whose Entry orders are still working.',
  completed_today: "Every cycle Exit closed in today's session, with all its orders and its P/L.",
  rejected_today:
    "Every order of the cycles that ended with nothing filled in today's session: refused by a risk limit, rejected, canceled or expired.",
  today:
    "Every order of the cycles behind today's return: those that completed today (realized) and those still holding a position (unrealized).",
  all_completed:
    "Every order of the strategy's completed cycles over all its runs, stopped runs included (they make up Completed, Realized P/L and Win rate). P/L is net of every fee, as Performance has it.",
  all_rejected:
    "Every order of the strategy's cycles that ended with nothing filled, over all its runs: refused by a risk limit, rejected, canceled or expired.",
};

/**
 * An options process (Wheel, PutWrite) keeps one cycle open for all its sales
 * (N482), so its open cycle means the process is running, filled or not.
 */
const PROCESS_DESCRIPTION: Partial<Record<RunDetailKindDto, string>> = {
  active:
    'An options process keeps one cycle open for all its sales while the run is on. It shows every order the process placed, filled or refused, and whether it holds a position now.',
  today:
    "Every order of the cycles behind today's return. An options process keeps one cycle open for all its sales, so its cycle is listed while the run is on.",
};

function cycleStatus(c: RunDetailCycleDto, process: boolean): { label: string; tone: Tone } {
  // Completed once every lot the cycle opened has closed (brief v0.2 §3.5), whatever the
  // worker's own status says: a stopped Wheel's cycle stays open, a state machine's closes early.
  if (c.outcome === 'completed') return CYCLE_STATUS.closed;
  if (c.outcome === 'active' && c.status === 'closed')
    return { label: 'Active, holding', tone: 'info' };
  if (process && (c.status === 'open' || c.status === 'exit_working'))
    return {
      label: c.holding ? 'Running, holding' : 'Running, no position',
      tone: 'info',
    };
  return CYCLE_STATUS[c.status];
}

const CYCLE_STATUS: Record<RunDetailCycleDto['status'], { label: string; tone: Tone }> = {
  closed: { label: 'Completed', tone: 'ok' },
  open: { label: 'Active, holding', tone: 'info' },
  exit_working: { label: 'Active, exiting', tone: 'info' },
  aborted: { label: 'Rejected', tone: 'danger' },
  entry_working: { label: 'Entering', tone: 'warn' },
};

function label(map: Record<string, string>, key: string) {
  return map[key] ?? key;
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * The orders behind one figure of a run (N305), opened by double-clicking the
 * figure: each order of the cycles it counts (or each working order), with
 * its cycle's outcome beside it. An order name opens its full details.
 */
export function RunDetailDialog({
  request,
  when,
  onClose,
  onOpenOrder,
}: {
  request: RunDetailRequest | null;
  when: (iso: string | null) => string;
  onClose: () => void;
  onOpenOrder: (orderId: string) => void;
}) {
  const [detail, setDetail] = useState<RunDetailDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const runtimeId = request?.runtime.id;
  const kind = request?.kind;

  useEffect(() => {
    if (!runtimeId || !kind) return;
    let live = true;
    setDetail(null);
    setError(null);
    apiClient.execution.runDetail(runtimeId, kind).then(
      (d) => live && setDetail(d),
      () => live && setError('These orders could not be loaded. Try again in a moment.'),
    );
    return () => {
      live = false;
    };
  }, [runtimeId, kind]);

  const title = request ? `${strategyLabel(request.runtime)} · ${request.column}` : '';
  const description = kind
    ? ((detail?.process ? PROCESS_DESCRIPTION[kind] : undefined) ?? KIND_DESCRIPTION[kind])
    : undefined;

  return (
    <Dialog
      open={request !== null}
      onClose={onClose}
      title={title}
      description={description}
      size="xl"
    >
      {error && <Alert>{error}</Alert>}
      {!detail && !error && <p className="text-sm">Loading orders…</p>}
      {detail && <DetailBody detail={detail} when={when} onOpenOrder={onOpenOrder} />}
      <div className="mt-4 flex justify-end">
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      </div>
    </Dialog>
  );
}

function DetailBody({
  detail,
  when,
  onOpenOrder,
}: {
  detail: RunDetailDto;
  when: (iso: string | null) => string;
  onOpenOrder: (orderId: string) => void;
}) {
  const phone = usePhone();
  const cycles = new Map(detail.cycles.map((c) => [c.id, c]));
  const withOrders = new Set(detail.orders.map((o) => o.cycleId));
  const bare = detail.cycles.filter((c) => !withOrders.has(c.id));
  const closed = detail.cycles.filter((c) => c.outcome === 'completed');
  const pnl = closed.reduce((sum, c) => sum + Number(c.realizedPnl ?? 0), 0);
  const wins = closed.filter((c) => Number(c.realizedPnl ?? 0) > 0).length;

  const summary = [
    detail.kind === 'working'
      ? `${plural(detail.orders.length, 'working order')} in ${plural(detail.totalCycles, 'cycle')}`
      : `${plural(detail.totalCycles, 'cycle')}, ${plural(detail.orders.length, 'order')}`,
  ];
  if ((detail.kind === 'completed' || detail.kind === 'completed_today') && closed.length > 0)
    summary.push(`${plural(wins, 'gain')}, ${plural(closed.length - wins, 'loss', 'losses')}`);

  return (
    <div className="space-y-3">
      <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
        <span>{summary.join(' · ')}</span>
        {(detail.kind === 'completed' ||
          detail.kind === 'completed_today' ||
          detail.kind === 'today') &&
          closed.length > 0 && (
            <span>
              Realized P/L{' '}
              <span className={signTone(pnl)}>
                <strong>{formatSignedMoney(pnl)}</strong>
              </span>
            </span>
          )}
      </p>
      {detail.totalCycles > detail.cycles.length && (
        <p className="text-sm text-ink-muted">
          Showing the newest {detail.cycles.length.toLocaleString('en-US')} of{' '}
          {detail.totalCycles.toLocaleString('en-US')} cycles.
        </p>
      )}
      {detail.cycles.length === 0 ? (
        <p className="text-sm text-ink-muted">Nothing to list: this figure is zero.</p>
      ) : phone ? (
        <DetailCards detail={detail} when={when} onOpenOrder={onOpenOrder} />
      ) : (
        <Table label={`${KIND_TITLE[detail.kind]} orders`}>
          <thead>
            <tr>
              <Th numeric>Cycle</Th>
              <Th>Cycle result</Th>
              <Th numeric>Cycle P/L</Th>
              <Th>Phase</Th>
              <Th>Order</Th>
              <Th>Instrument</Th>
              <Th>Side</Th>
              <Th numeric>Filled / qty</Th>
              <Th>Type</Th>
              <Th>Status</Th>
              <Th>Submitted</Th>
              <Th>Filled</Th>
              <OrderPriceHeads />
            </tr>
          </thead>
          <tbody>
            {detail.orders.map((o) => {
              const c = cycles.get(o.cycleId);
              const s = ORDER_STATE[o.state];
              return (
                <tr key={o.id} className="hover:bg-surface-2">
                  {c ? (
                    <CycleCells cycle={c} process={detail.process} when={when} />
                  ) : (
                    <td colSpan={3} />
                  )}
                  <Td>{PHASE_LABELS[o.phase]}</Td>
                  <Td>
                    <button
                      type="button"
                      className="text-left font-medium underline"
                      onClick={() => onOpenOrder(o.id)}
                    >
                      {o.legLabel}
                      <span className="sr-only"> details</span>
                    </button>
                  </Td>
                  <Td>
                    <Ticker symbol={o.symbol} />
                  </Td>
                  <Td>{label(SIDE_LABELS, o.side)}</Td>
                  <Td numeric sortValue={Number(o.filledQuantity)}>
                    {o.filledQuantity} / {o.quantity}
                  </Td>
                  <Td>
                    {label(ORDER_TYPE_LABELS, o.orderType)}
                    {o.limitPrice ? ` ${formatPrice(o.limitPrice)}` : ''}
                  </Td>
                  <Td sortValue={s.label}>
                    <Badge tone={s.tone}>{s.label}</Badge>
                    {o.reason && (
                      <span className="mt-0.5 block max-w-[16rem] text-xs text-ink-muted">
                        {o.reason}
                      </span>
                    )}
                  </Td>
                  <Td className="whitespace-nowrap">
                    <When iso={o.submittedAt} when={when} />
                  </Td>
                  <Td className="whitespace-nowrap">
                    <When iso={o.filledAt} when={when} />
                  </Td>
                  <OrderPriceCells order={o} when={when} />
                </tr>
              );
            })}
            {bare.map((c) => (
              <tr key={c.id}>
                <CycleCells cycle={c} process={detail.process} when={when} />
                <Td>—</Td>
                <Td className="text-ink-muted">No orders</Td>
                <Td>{''}</Td>
                <Td>{''}</Td>
                <Td numeric>{''}</Td>
                <Td>{''}</Td>
                <Td>{''}</Td>
                <Td>{''}</Td>
                <Td>{''}</Td>
                <Td numeric>{''}</Td>
                <Td numeric>{''}</Td>
                <Td numeric>{''}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </div>
  );
}

/** The cycle's number, outcome (with when it ended and any note) and P/L. */
function CycleCells({
  cycle: c,
  process,
  when,
}: {
  cycle: RunDetailCycleDto;
  process: boolean;
  when: (iso: string | null) => string;
}) {
  const s = cycleStatus(c, process);
  return (
    <>
      <Td numeric sortValue={c.seq} className="tabular-nums">
        {c.seq}
      </Td>
      <Td sortValue={s.label}>
        <Badge tone={s.tone}>{s.label}</Badge>
        <span className="mt-0.5 block text-xs whitespace-nowrap text-ink-muted">
          {c.closedAt
            ? `Ended ${when(c.closedAt)}`
            : `${process ? 'Started' : 'Entry fired'} ${when(c.entryTriggeredAt)}`}
        </span>
        {c.note && (
          <span className="mt-0.5 block max-w-[16rem] text-xs text-ink-muted">{c.note}</span>
        )}
      </Td>
      <Td numeric sortValue={c.realizedPnl === null ? '' : Number(c.realizedPnl)}>
        <CyclePnl cycle={c} />
      </Td>
    </>
  );
}

/** A completed cycle's net P/L after fees and its return, as Performance shows them (§3.4). */
function CyclePnl({ cycle: c }: { cycle: RunDetailCycleDto }) {
  if (c.realizedPnl === null) return <span className="text-ink-muted">—</span>;
  return (
    <>
      <span className={signTone(c.realizedPnl)}>{formatSignedMoney(c.realizedPnl)}</span>
      {c.returnPct !== null && (
        <span className={cx('block text-xs', signTone(c.returnPct))}>
          {formatPct(c.returnPct, true)}
        </span>
      )}
      {c.fees !== null && Number(c.fees) > 0 && (
        <span className="block text-xs text-ink-muted">after {formatMoney(c.fees)} fees</span>
      )}
    </>
  );
}

function When({ iso, when }: { iso: string | null; when: (iso: string | null) => string }) {
  return iso ? <time dateTime={iso}>{when(iso)}</time> : <span className="text-ink-muted">—</span>;
}

/**
 * The same orders as cards on a phone (mobile cockpit brief v0.2 §2.4): one card
 * per cycle with its outcome and P/L, its orders listed inside.
 */
function DetailCards({
  detail,
  when,
  onOpenOrder,
}: {
  detail: RunDetailDto;
  when: (iso: string | null) => string;
  onOpenOrder: (orderId: string) => void;
}) {
  return (
    <ul aria-label={`${KIND_TITLE[detail.kind]} orders`} className="space-y-2" data-phone>
      {detail.cycles.map((c) => {
        const s = cycleStatus(c, detail.process);
        const orders = detail.orders.filter((o) => o.cycleId === c.id);
        return (
          <li key={c.id} className="rounded-lg border border-line p-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">Cycle {c.seq}</span>
              <Badge tone={s.tone}>{s.label}</Badge>
              {c.realizedPnl !== null && (
                <span className="text-right">
                  <CyclePnl cycle={c} />
                </span>
              )}
            </div>
            <p className="text-xs text-ink-muted">
              {c.closedAt
                ? `Ended ${when(c.closedAt)}`
                : `${detail.process ? 'Started' : 'Entry fired'} ${when(c.entryTriggeredAt)}`}
            </p>
            {c.note && <p className="text-xs break-words text-ink-muted">{c.note}</p>}
            {orders.length === 0 ? (
              <p className="mt-1 text-ink-muted">No orders</p>
            ) : (
              <ul className="mt-2 space-y-2 border-t border-line pt-2">
                {orders.map((o) => {
                  const st = ORDER_STATE[o.state];
                  return (
                    <li key={o.id}>
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          className="min-h-11 min-w-0 text-left font-medium break-words underline"
                          onClick={() => onOpenOrder(o.id)}
                        >
                          {o.legLabel}
                          <span className="sr-only"> details</span>
                        </button>
                        <Badge tone={st.tone}>{st.label}</Badge>
                      </div>
                      <p className="text-content">
                        {PHASE_LABELS[o.phase]} · {label(SIDE_LABELS, o.side)}{' '}
                        <span className="tabular-nums">
                          {o.filledQuantity} / {o.quantity}
                        </span>{' '}
                        <Ticker symbol={o.symbol} className="font-semibold" /> ·{' '}
                        {label(ORDER_TYPE_LABELS, o.orderType)}
                        {o.limitPrice ? ` ${formatPrice(o.limitPrice)}` : ''}
                      </p>
                      {o.averagePrice !== null && (
                        <p className="text-content">
                          Filled at{' '}
                          <span className="tabular-nums">{formatPrice(o.averagePrice)}</span>
                          {o.filledAt && <> · {when(o.filledAt)}</>}
                        </p>
                      )}
                      {o.reason && <p className="break-words text-ink-muted">{o.reason}</p>}
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}
