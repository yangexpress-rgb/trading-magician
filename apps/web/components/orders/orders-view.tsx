'use client';

import {
  ApiError,
  type ExecutionStatusDto,
  type IncidentDto,
  type OrderRowDto,
  type OrderSortDto,
  type PositionDto,
  type RuntimeSummaryDto,
  type ScheduledRowDto,
} from '@tm/contracts';
import { formatDateTime, STRATEGY_CATEGORY_LABELS, type DisplayPreferences } from '@tm/domain';
import {
  Alert,
  Badge,
  Button,
  cx,
  Dialog,
  EmptyState,
  OrdersIcon,
  PageTabs,
  pageTabActiveClass,
  pageTabClass,
  Table,
  Td,
  TextField,
  Th,
} from '@tm/ui';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { apiClient } from '@/lib/api-client';
import {
  describeHolding,
  formatPrice,
  INCIDENT_LABELS,
  ORDER_STATE,
  PHASE_LABELS,
  RUNTIME_STATUS,
  runtimeShownStatus,
  SOURCE_LABELS,
  VIEW_LABELS,
} from '@/lib/order-text';
import { ORDER_TYPE_LABELS, SIDE_LABELS } from '@/lib/strategy-text';
import {
  activeToday,
  byGainDesc,
  emptyRuntimeFilters,
  matchesQuick,
  parseRuntimeView,
  RUNTIME_VIEW_KEY,
  type RuntimeListFilters,
  type RuntimeView,
} from '@/lib/runtime-list';
import { OrderDrawer } from './order-drawer';
import { CyclesTab } from './cycles-tab';
import { RunDetailDialog, type RunDetailRequest } from './run-detail';
import { OrderPriceCells } from './order-prices';
import { RuntimeList, type RunPaging } from './runtime-list';
import { CycleCounts } from './cycle-counts';
import { RunMoney } from './run-money';
import { OrderCards, PositionCards, RunCards, ScheduledCards } from './phone-cards';
import { PhoneExecutionFilters } from './phone-filters';
import { usePhone } from '@/lib/phone';
import {
  AccountLabel,
  accountTail,
  accountText,
  firstWords,
} from '@/components/accounts/account-label';
import { AccountStatusLine } from '@/components/orders/account-status-line';
import { StrategyRef, strategyLabel } from './strategy-ref';
import { GainMoney, GainPct } from '@/components/gain';
import {
  FILTER_PARAMS,
  filtersToSearch,
  parseOrderFilters,
  type OrderFilters,
} from '@/lib/order-filters';
import { filtersFromParams, filtersToParams, type ColumnFilters } from '@/lib/list-table';
import {
  BAR_PARAMS,
  DATE_PRESETS,
  hasLinkFilters,
  presetOf,
  STRATEGY_STATUSES,
  strategyStatusOf,
  todayIn,
} from '@/lib/execution-filters';
import {
  AccountButtons,
  DateRangeButtons,
  ExecutionFilterBar,
  type BarChange,
  type BarState,
  type Chip,
} from './execution-filter-bar';
import { EXECUTION_TABS, executionPath, tabOf, type ExecutionTab } from '@/lib/execution-tabs';
import { useOrders, useStoppedRuns, type LiveState, type OrdersData } from './use-orders';
import { PAGE_SIZE, Pager, pageFrom } from '@/components/list/pager';

const LIVE_TEXT: Record<LiveState, string> = {
  connecting: 'Connecting to live updates…',
  live: 'Live updates on',
  reconnecting: 'Reconnecting live updates…',
};

/** Price incidents close themselves once prices are current again (N328). */
const selfClosing = (i: IncidentDto) => i.kind === 'stale_data';

/** A subscribed-but-silent price incident has its own label (N328). */
function incidentLabel(i: IncidentDto) {
  const state = (i.details as { state?: unknown } | null)?.state;
  return i.kind === 'stale_data' && state === 'silent' ? 'Silent prices' : INCIDENT_LABELS[i.kind];
}

/** "3 min 12 s", "45 s", "1 h 4 min". */
function durationText(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 === 0 ? `${m} min` : `${m} min ${s % 60} s`;
  const h = Math.floor(m / 60);
  return m % 60 === 0 ? `${h} h` : `${h} h ${m % 60} min`;
}

function label(map: Record<string, string>, key: string) {
  return map[key] ?? key;
}

function errorText(e: unknown, fallback: string) {
  return e instanceof ApiError ? e.message : fallback;
}

// ---------------------------------------------------------------------------
// Kill switch, paused strategies and running strategies
// ---------------------------------------------------------------------------

function ExecutionBanner({
  status,
  when,
  onChanged,
}: {
  status: ExecutionStatusDto;
  when: (iso: string) => string;
  onChanged: () => void;
}) {
  const [dialog, setDialog] = useState<null | 'release' | 'cancel-all'>(null);
  const [resolving, setResolving] = useState<IncidentDto | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const paused = status.runtimes.filter((r) => r.status === 'paused');
  const working = status.runtimes.reduce((n, r) => n + r.workingOrders, 0);

  async function run(fn: () => Promise<string>) {
    setBusy(true);
    setError(null);
    try {
      setDone(await fn());
      setDialog(null);
      setResolving(null);
      onChanged();
    } catch (e) {
      setError(errorText(e, 'Something went wrong. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  const closed = status.recentlyClosed ?? [];
  if (
    !status.halted &&
    paused.length === 0 &&
    status.incidents.length === 0 &&
    closed.length === 0 &&
    !done
  )
    return null;
  return (
    <div className="mb-4 space-y-2">
      {status.incidents.length > 0 && (
        <section
          aria-labelledby="incidents-heading"
          className="rounded-md border border-danger/40 bg-danger-soft px-3 py-2 text-sm"
        >
          <h2 id="incidents-heading" className="font-semibold text-danger">
            {status.incidents.length === 1
              ? '1 open incident'
              : `${status.incidents.length} open incidents`}
          </h2>
          <ul className="mt-1 space-y-2">
            {status.incidents.map((i) => (
              <li key={i.id} className="flex flex-wrap items-start gap-2">
                <Badge tone="danger">{incidentLabel(i)}</Badge>
                <span className="min-w-0 flex-1">
                  {i.summary}{' '}
                  <span className="text-xs text-ink-muted">Opened {when(i.openedAt)}</span>
                </span>
                {selfClosing(i) ? (
                  <span className="text-xs text-ink-muted">
                    Closes on its own once prices are current for 30 s
                  </span>
                ) : (
                  <Button
                    size="sm"
                    onClick={() => {
                      setNote('');
                      setError(null);
                      setResolving(i);
                    }}
                  >
                    Mark resolved
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {closed.length > 0 && (
        <details className="rounded-md border border-line px-3 py-2 text-sm">
          <summary className="cursor-pointer text-ink-muted">
            {closed.length === 1
              ? '1 price incident closed on its own lately'
              : `${closed.length} price incidents closed on their own lately`}
          </summary>
          <ul className="mt-1 space-y-2">
            {closed.map((i) => (
              <li key={i.id} className="flex flex-wrap items-start gap-2">
                <Badge tone="neutral">{incidentLabel(i)}</Badge>
                <span className="min-w-0 flex-1">
                  {i.summary}{' '}
                  <span className="text-xs text-ink-muted">
                    Opened {when(i.openedAt)}
                    {i.durationSec !== null
                      ? `, lasted ${durationText(i.durationSec)}`
                      : `, closed ${when(i.resolvedAt)}`}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {status.halted && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-3 rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-warn"
        >
          <span className="font-semibold">All trading is paused.</span>
          <span>
            The kill switch stops every strategy from sending new orders. Working orders stay open
            until you cancel them.
            {status.halted.reason ? ` Reason: ${status.halted.reason}.` : ''}
          </span>
          <span className="ml-auto flex gap-2">
            <Button
              size="sm"
              variant="danger"
              disabled={working === 0}
              onClick={() => setDialog('cancel-all')}
            >
              Cancel all working orders
            </Button>
            <Button size="sm" onClick={() => setDialog('release')}>
              Release kill switch
            </Button>
          </span>
        </div>
      )}
      {paused
        .filter((r) => !status.halted || r.pauseReason !== 'Kill switch engaged')
        .map((r) => (
          <div
            key={r.id}
            role="status"
            className="flex flex-wrap items-center gap-3 rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-warn"
          >
            <span>
              <span className="font-semibold">
                {strategyLabel(r)} is paused on {accountText(r.accountName, r.accountMode)}.
              </span>{' '}
              {r.pauseReason ?? ''}
            </span>
            <Button
              size="sm"
              className="ml-auto"
              disabled={busy || status.halted !== null}
              onClick={() =>
                void run(async () => {
                  await apiClient.execution.resume(r.id);
                  return `${strategyLabel(r)} resumed.`;
                })
              }
            >
              Resume {strategyLabel(r)}
            </Button>
          </div>
        ))}
      {done && <Alert tone="ok">{done}</Alert>}
      {error && !dialog && !resolving && <Alert>{error}</Alert>}
      <Dialog
        open={resolving !== null}
        onClose={() => setResolving(null)}
        title="Mark this incident resolved?"
        description="Confirm you have checked it. Paused strategies stay paused until you resume them."
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const incident = resolving;
            if (!incident) return;
            void run(async () => {
              await apiClient.execution.resolveIncident(
                incident.id,
                note.trim() ? { note: note.trim() } : {},
              );
              return `${INCIDENT_LABELS[incident.kind]} marked resolved.`;
            });
          }}
        >
          <TextField
            label="What you found (optional)"
            name="incident-note"
            value={note}
            maxLength={500}
            onChange={(e) => setNote(e.target.value)}
          />
          {error && (
            <div className="mt-3">
              <Alert>{error}</Alert>
            </div>
          )}
          <div className="mt-4 flex justify-end gap-2">
            <Button onClick={() => setResolving(null)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={busy}>
              Mark resolved
            </Button>
          </div>
        </form>
      </Dialog>
      <Dialog
        open={dialog === 'cancel-all'}
        onClose={() => setDialog(null)}
        title="Cancel all working orders?"
        description={`Requests a cancel for ${working === 1 ? 'the 1 working order' : `all ${working} working orders`} across your strategies. Positions are not closed.`}
      >
        {error && <Alert>{error}</Alert>}
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={() => setDialog(null)}>Keep orders</Button>
          <Button
            variant="danger"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const { requested } = await apiClient.orders.cancelAll();
                return `Cancel requested for ${requested} ${requested === 1 ? 'order' : 'orders'}.`;
              })
            }
          >
            {busy ? 'Canceling…' : 'Cancel all orders'}
          </Button>
        </div>
      </Dialog>
      <Dialog
        open={dialog === 'release'}
        onClose={() => setDialog(null)}
        title="Release the kill switch?"
        description="Strategies stay paused. Resume each one when you are ready."
      >
        {error && <Alert>{error}</Alert>}
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={() => setDialog(null)}>Keep paused</Button>
          <Button
            variant="primary"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await apiClient.execution.killSwitch({ engaged: false });
                return 'Kill switch released. Paused strategies stay paused until you resume them.';
              })
            }
          >
            Release
          </Button>
        </div>
      </Dialog>
    </div>
  );
}

function KillSwitchButton({
  status,
  onChanged,
}: {
  status: ExecutionStatusDto | null;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!status || status.halted) return null;
  return (
    <>
      <Button variant="danger" onClick={() => setOpen(true)}>
        Pause all trading
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Pause all trading?"
        description="The kill switch stops every strategy from sending new orders. It cancels nothing; you can cancel working orders separately afterwards."
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            apiClient.execution
              .killSwitch({ engaged: true, ...(reason.trim() ? { reason: reason.trim() } : {}) })
              .then(
                () => {
                  setOpen(false);
                  onChanged();
                },
                (err: unknown) => setError(errorText(err, 'Could not pause trading.')),
              )
              .finally(() => setBusy(false));
          }}
        >
          <TextField
            label="Reason (optional)"
            name="kill-reason"
            value={reason}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
          />
          {error && (
            <div className="mt-3">
              <Alert>{error}</Alert>
            </div>
          )}
          <div className="mt-4 flex justify-end gap-2">
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" variant="danger" disabled={busy}>
              {busy ? 'Pausing…' : 'Pause all trading'}
            </Button>
          </div>
        </form>
      </Dialog>
    </>
  );
}

/** List or cards, remembered in this browser (N304). */
function useRuntimeView() {
  const [view, setView] = useState<RuntimeView>('list');
  useEffect(() => {
    try {
      setView(parseRuntimeView(window.localStorage.getItem(RUNTIME_VIEW_KEY)));
    } catch {
      // Storage can be blocked; the list stays.
    }
  }, []);
  const choose = (v: RuntimeView) => {
    setView(v);
    try {
      window.localStorage.setItem(RUNTIME_VIEW_KEY, v);
    } catch {
      // The choice still applies on this page.
    }
  };
  return [view, choose] as const;
}

/** The List/Cards switch; it sits in the tab row, before the Paper badge (N485). */
function RuntimeViewSwitch({
  view,
  onChoose,
}: {
  view: RuntimeView;
  onChoose: (v: RuntimeView) => void;
}) {
  return (
    <div role="group" aria-label="Show strategies as" className="flex gap-1">
      {(['list', 'cards'] as const).map((v) => (
        <Button
          key={v}
          size="sm"
          variant={view === v ? 'primary' : 'secondary'}
          aria-pressed={view === v}
          onClick={() => onChoose(v)}
        >
          {v === 'list' ? 'List' : 'Cards'}
        </Button>
      ))}
    </div>
  );
}

function Runtimes({
  phone,
  view,
  status,
  highlight,
  when,
  whenShort,
  onOrders,
  onPositions,
  onDetail,
  paging,
  columnFilters,
  onColumnFilters,
}: {
  /** Phones show cards that open by tap (mobile cockpit §2.4). */
  phone: boolean;
  /** The list's header filters, in the page address (N593). */
  columnFilters: ColumnFilters;
  onColumnFilters: (filters: ColumnFilters) => void;
  /**
   * The Stopped list, which can run past one page: every run is here, sorted
   * as a whole, then shown 50 to a page.
   */
  paging?: RunPaging | undefined;
  view: RuntimeView;
  status: ExecutionStatusDto;
  highlight: string | undefined;
  when: (iso: string) => string;
  /** Without seconds, so the list's date columns stay narrow. */
  whenShort: (iso: string) => string;
  /** The drill-in (brief v0.3 §3.3): this run's orders. */
  onOrders: (runtime: RuntimeSummaryDto) => void;
  /** This strategy's positions. */
  onPositions: (runtime: RuntimeSummaryDto) => void;
  onDetail: (request: RunDetailRequest) => void;
}) {
  const [filters, setFilters] = useState<RuntimeListFilters>(emptyRuntimeFilters);
  const cardCount = phone
    ? status.runtimes.length
    : status.runtimes.filter((r) => matchesQuick(r, filters, status.todaySession)).length;
  return (
    <section aria-labelledby="runtimes-heading">
      <h2 id="runtimes-heading" className="sr-only">
        Strategies in execution
      </h2>
      {phone ? (
        <RunCards
          runtimes={pageOf([...status.runtimes].sort(byGainDesc), paging)}
          highlight={highlight}
          when={when}
          onOrders={onOrders}
          onDetail={(runtime, kind, column) => onDetail({ runtime, kind, column })}
        />
      ) : view === 'list' ? (
        <RuntimeList
          runtimes={status.runtimes}
          highlight={highlight}
          when={whenShort}
          onOrders={onOrders}
          onPositions={onPositions}
          onDetail={onDetail}
          filters={filters}
          onFilters={setFilters}
          columnFilters={columnFilters}
          onColumnFilters={onColumnFilters}
          todaySession={status.todaySession}
          paging={paging}
        />
      ) : (
        <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {pageOf(
            status.runtimes
              .filter((r) => matchesQuick(r, filters, status.todaySession))
              .sort(byGainDesc),
            paging,
          ).map((r) => {
            const s = RUNTIME_STATUS[runtimeShownStatus(r)];
            const isNew = highlight === r.strategyId && r.status !== 'stopped';
            return (
              <li
                key={r.id}
                aria-label={`${strategyLabel(r)}${isNew ? ', just started' : ''}`}
                className={cx(
                  'rounded-lg border bg-surface p-3 text-sm',
                  isNew ? 'border-accent ring-2 ring-accent/40' : 'border-line',
                )}
              >
                {/* Name on its own line, status left-aligned on the line under it (N247). */}
                <StrategyRef
                  strategyId={r.strategyId}
                  strategyName={r.strategyName}
                  strategyNumber={r.strategyNumber}
                  className="block font-semibold underline"
                />
                <div className="mt-1 flex flex-wrap items-center justify-start gap-2">
                  <Badge tone={s.tone}>{s.label}</Badge>
                  {isNew && <Badge tone="info">Just started</Badge>}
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
                <CycleCounts
                  cycles={r.cycles}
                  machine={r.machine ? { strategyId: r.strategyId } : undefined}
                />
                <div className="mt-1 -ml-3 flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => onOrders(r)}>
                    Show its orders
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {/* The list draws its own pager, under its filtered rows. */}
      {paging && (phone || view !== 'list') && (
        <Pager page={paging.page} total={cardCount} noun="stopped runs" onPage={paging.onPage} />
      )}
    </section>
  );
}

/** The runs of the page `paging` asks for, after sorting the whole list; all of them without it. */
function pageOf<T>(rows: T[], paging: RunPaging | undefined): T[] {
  if (!paging) return rows;
  const start = (paging.page - 1) * PAGE_SIZE;
  return rows.slice(start, start + PAGE_SIZE);
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/** An order's strategy as its S number alone, linked, with the name on hover (N489). */
function StrategyNumber({ order: o }: { order: OrderRowDto }) {
  const className = cx(
    'underline',
    o.strategyNumber ? 'font-mono text-xs' : 'inline-block max-w-[10rem] truncate align-bottom',
  );
  const text = o.strategyNumber ?? o.strategyName;
  if (!o.strategyId)
    return (
      <span className={className} title={strategyLabel(o)}>
        {text}
      </span>
    );
  return (
    <Link href={`/strategy-lab/${o.strategyId}`} className={className} title={strategyLabel(o)}>
      {text}
    </Link>
  );
}

/** Column 8 is Submitted; keep in step with the headers below. */

/**
 * The sort a header click asks for (N303's order): first low to high, then
 * high to low, then back to the list's own order, newest submitted first.
 * That order is Submitted high to low, so Submitted starts there.
 */
function nextOrderSort(
  sort: OrderSortDto | undefined,
  dir: 'asc' | 'desc' | undefined,
  col: OrderSortDto,
): { sort: OrderSortDto | undefined; dir: 'asc' | 'desc' | undefined } {
  const current = sort ?? 'submitted';
  const currentDir = sort ? (dir ?? 'asc') : 'desc';
  if (current !== col) return { sort: col, dir: 'asc' };
  if (currentDir === 'asc') return col === 'submitted' ? CLEAR : { sort: col, dir: 'desc' };
  return col === 'submitted' ? { sort: col, dir: 'asc' } : CLEAR;
}
const CLEAR = { sort: undefined, dir: undefined };

function OrdersTable({
  orders,
  sort,
  dir,
  onSort,
  when,
  onOpen,
  onCycle,
}: {
  orders: OrderRowDto[];
  /** The column the server sorted the whole list by; newest submitted first without one. */
  sort: OrderSortDto | undefined;
  dir: 'asc' | 'desc' | undefined;
  onSort: (sort: OrderSortDto | undefined, dir: 'asc' | 'desc' | undefined) => void;
  when: (iso: string | null) => string;
  onOpen: (id: string) => void;
  onCycle: (o: OrderRowDto) => void;
}) {
  // The server sorts every order before cutting the list into pages of 50, so
  // a header sorts the whole list, not just this page; the rows arrive in order.
  const shownSort = sort ?? 'submitted';
  const shownDir = sort ? (dir ?? 'asc') : 'desc';
  const head = (col: OrderSortDto, label: ReactNode, numeric = false, title?: string) => {
    const active = shownSort === col;
    const next = nextOrderSort(sort, dir, col);
    const mark = (
      <span
        aria-hidden
        data-mark={active ? (shownDir === 'asc' ? '▲' : '▼') : '↕'}
        className={cx(
          'absolute top-1/2 w-2 -translate-y-1/2 text-center text-[0.65rem] before:content-[attr(data-mark)]',
          numeric ? '-left-3' : '-right-3',
          !active && 'opacity-30',
        )}
      />
    );
    return (
      <Th
        numeric={numeric}
        sort={active ? (shownDir === 'asc' ? 'ascending' : 'descending') : 'none'}
      >
        {/* Drawn as the shared table's sort buttons are, so the header looks the same. */}
        <button
          type="button"
          onClick={() => onSort(next.sort, next.dir)}
          title={
            title ??
            (next.sort === undefined
              ? 'Back to newest first'
              : next.dir === 'asc'
                ? 'Sort low to high'
                : 'Sort high to low')
          }
          className={cx(
            'relative rounded font-[inherit] tracking-[inherit] [text-transform:inherit] hover:text-ink',
            numeric ? 'text-right' : 'text-left',
            active && 'text-ink',
          )}
        >
          {numeric && mark}
          {label}
          {!numeric && mark}
        </button>
      </Th>
    );
  };
  return (
    <Table label="Orders" sortable={false}>
      <thead>
        <tr>
          {head('order', 'Order')}
          {head('number', 'Number')}
          {head('phase', 'Phase')}
          {head('instrument', 'Instrument')}
          {head('side', 'Side')}
          {head('filled', 'Filled / qty', true)}
          {head('type', 'Type')}
          {head('status', 'Status')}
          {head('submitted', 'Submitted')}
          {head('filledAt', 'Filled')}
          {head('entryPrice', 'Entry price', true)}
          {head('exitPrice', 'Exit price', true)}
          {/* A live quote, not stored with the order, so the list can't sort by it. */}
          <Th numeric>
            <span title="The instrument's latest price, kept fresh while Orders is open">
              Last price
            </span>
          </Th>
          {head('account', 'Account')}
          {head('mode', 'Mode')}
        </tr>
      </thead>
      <tbody>
        {orders.map((o) => {
          const s = ORDER_STATE[o.state];
          return (
            <tr key={o.id} className="hover:bg-surface-2">
              <Td sortValue={o.legLabel}>
                {/* One line (N489, N492): the full text shows on hover and in the drawer. */}
                <div
                  className="flex max-w-[16rem] items-baseline gap-1 whitespace-nowrap"
                  title={[
                    o.legLabel,
                    o.source !== 'strategy' ? `(${SOURCE_LABELS[o.source].toLowerCase()})` : '',
                    o.source === 'system' && o.closeReason ? o.closeReason : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  <button
                    type="button"
                    className="min-w-0 truncate text-left font-medium underline"
                    aria-label={`${o.legLabel} details`}
                    onClick={() => onOpen(o.id)}
                  >
                    {/* The first 3 words (N492); the whole name on hover. */}
                    {firstWords(o.legLabel, 3)}
                  </button>
                  {o.source !== 'strategy' && (
                    <span className="shrink-0 text-xs text-ink-muted">
                      ({SOURCE_LABELS[o.source].toLowerCase()})
                    </span>
                  )}
                </div>
              </Td>
              {/* The strategy's S number only (N489); its name shows on hover. */}
              <Td className="whitespace-nowrap" sortValue={o.strategyNumber ?? o.strategyName}>
                <StrategyNumber order={o} />{' '}
                <button
                  type="button"
                  className="text-xs text-ink-muted underline"
                  onClick={() => onCycle(o)}
                >
                  cycle {o.cycleSeq}
                </button>
              </Td>
              <Td>{PHASE_LABELS[o.phase]}</Td>
              <Td>{o.symbol}</Td>
              <Td>{label(SIDE_LABELS, o.side)}</Td>
              <Td numeric>
                {o.filledQuantity} / {o.quantity}
              </Td>
              <Td>
                {label(ORDER_TYPE_LABELS, o.orderType)}
                {o.limitPrice ? ` ${formatPrice(o.limitPrice)}` : ''}
              </Td>
              <Td>
                <Badge tone={s.tone}>{s.label}</Badge>
                {o.cancelRequested && o.state !== 'canceled' && (
                  <span className="ml-1 text-xs text-ink-muted">cancel requested</span>
                )}
              </Td>
              <Td
                className="whitespace-nowrap text-content"
                sortValue={Date.parse(o.submittedAt ?? o.createdAt)}
              >
                {when(o.submittedAt)}
              </Td>
              <Td className="whitespace-nowrap text-content">{when(o.filledAt)}</Td>
              <OrderPriceCells order={o} when={when} />
              <Td sortValue={o.accountName}>
                {/* One line, last 4 of the account number (N492); the full name on hover. */}
                <span
                  className="whitespace-nowrap"
                  title={accountText(o.accountName, o.accountMode)}
                >
                  {accountTail(o.accountName)}
                </span>
              </Td>
              <Td>{o.mode === 'paper' ? 'Paper' : 'Live'}</Td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}

function ScheduledTable({
  rows,
  when,
}: {
  rows: ScheduledRowDto[];
  when: (iso: string | null) => string;
}) {
  return (
    <Table label="Scheduled legs">
      <thead>
        <tr>
          <Th>Leg</Th>
          <Th>Strategy</Th>
          <Th>Phase</Th>
          <Th>Instrument</Th>
          <Th>Side</Th>
          <Th>Due</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id}>
            <Td className="font-medium">{r.legLabel}</Td>
            <Td>
              <StrategyRef
                strategyId={r.strategyId}
                strategyName={r.strategyName}
                strategyNumber={r.strategyNumber}
              />{' '}
              <span className="text-xs text-ink-muted">cycle {r.cycleSeq}</span>
            </Td>
            <Td>{PHASE_LABELS[r.phase]}</Td>
            <Td>{r.symbol ?? '—'}</Td>
            <Td>{r.side ? label(SIDE_LABELS, r.side) : '—'}</Td>
            <Td className="whitespace-nowrap text-content">{when(r.dueAt)}</Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function Positions({
  phone,
  positions,
  when,
  onChanged,
}: {
  phone: boolean;
  positions: PositionDto[];
  when: (iso: string | null) => string;
  onChanged: () => void;
}) {
  const [closing, setClosing] = useState<PositionDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <section aria-labelledby="positions-heading">
      <h2 id="positions-heading" className="sr-only">
        Positions
      </h2>
      {positions.length === 0 ? (
        <p className="text-sm text-ink-muted">No open positions.</p>
      ) : phone ? (
        <PositionCards positions={positions} when={when} onClose={setClosing} />
      ) : (
        <Table label="Positions">
          <thead>
            <tr>
              <Th>Number</Th>
              <Th>Strategy</Th>
              <Th>Instrument</Th>
              <Th numeric>Position</Th>
              <Th numeric>Avg cost</Th>
              <Th numeric>Last price</Th>
              <Th numeric>Market value</Th>
              <Th numeric>Gain $</Th>
              <Th numeric>Gain %</Th>
              <Th numeric>Last fill</Th>
              <Th>Account</Th>
              <Th>Strategy status</Th>
              <Th>
                <span className="sr-only">Actions</span>
              </Th>
            </tr>
          </thead>
          <tbody>
            {positions.map((p) => (
              <tr key={`${p.runtimeId}:${p.instrumentId}`}>
                {/* The strategy's S number in its own column (N516). */}
                <Td className="whitespace-nowrap" sortValue={p.strategyNumber ?? ''}>
                  {p.strategyNumber ? (
                    <span className="font-mono text-xs">{p.strategyNumber}</span>
                  ) : (
                    <span className="text-ink-muted">—</span>
                  )}
                </Td>
                {/* One line, "..." past the width; the whole name on hover (N516). */}
                <Td sortValue={p.strategyName}>
                  {p.strategyId ? (
                    <Link
                      href={`/strategy-lab/${p.strategyId}`}
                      className="block max-w-[14rem] truncate underline"
                      title={strategyLabel(p)}
                    >
                      {p.strategyName}
                    </Link>
                  ) : (
                    <span className="block max-w-[14rem] truncate" title={strategyLabel(p)}>
                      {p.strategyName}
                    </span>
                  )}
                </Td>
                <Td className="whitespace-nowrap">{p.symbol}</Td>
                <Td numeric>{describeHolding(p.quantity)}</Td>
                <Td numeric>{formatPrice(p.averageCost)}</Td>
                <Td numeric sortValue={p.lastPrice === null ? undefined : Number(p.lastPrice)}>
                  <span
                    title={
                      p.lastPriceAt
                        ? `Price ${when(p.lastPriceAt)}${p.lastPriceStale ? ', older than the stale limit' : ''}`
                        : 'No price yet'
                    }
                  >
                    {formatPrice(p.lastPrice)}
                    {p.lastPriceStale ? (
                      <span className="text-xs text-ink-muted"> (stale)</span>
                    ) : null}
                  </span>
                </Td>
                <Td numeric sortValue={p.marketValue === null ? undefined : Number(p.marketValue)}>
                  {p.marketValue === null ? '—' : formatPrice(p.marketValue)}
                </Td>
                {/* Gain or loss on what was paid (N515). */}
                <Td numeric sortValue={p.unrealized === null ? undefined : Number(p.unrealized)}>
                  <GainMoney value={p.unrealized} />
                </Td>
                <Td
                  numeric
                  sortValue={p.unrealizedPct === null ? undefined : Number(p.unrealizedPct)}
                >
                  <GainPct value={p.unrealizedPct} />
                </Td>
                <Td numeric sortValue={Date.parse(p.lastFillAt)}>
                  <span title={when(p.lastFillAt)}>{formatPrice(p.lastFillPrice)}</span>
                </Td>
                <Td sortValue={p.accountName}>
                  {/* One line, last 4 of the account number, as on Orders (N492, N516). */}
                  <span
                    className="whitespace-nowrap"
                    title={accountText(p.accountName, p.accountMode)}
                  >
                    {accountTail(p.accountName)}
                  </span>
                </Td>
                <Td>
                  <Badge tone={RUNTIME_STATUS[p.runtimeStatus].tone}>
                    {RUNTIME_STATUS[p.runtimeStatus].label}
                  </Badge>
                </Td>
                <Td>
                  {p.closing ? (
                    <span className="text-xs text-ink-muted">Close order working</span>
                  ) : p.runtimeStatus === 'stopped' ? (
                    <Button size="sm" variant="danger" onClick={() => setClosing(p)}>
                      Close {p.symbol}
                    </Button>
                  ) : null}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <Dialog
        open={closing !== null}
        onClose={() => setClosing(null)}
        title={closing ? `Close ${closing.symbol} position?` : 'Close position?'}
        description={
          closing
            ? `Sends a market order to ${Number(closing.quantity) > 0 ? 'sell' : 'buy back'} ${describeHolding(closing.quantity).toLowerCase()} for ${strategyLabel(closing)}. It is recorded as your order, not the strategy's.`
            : undefined
        }
      >
        {error && <Alert>{error}</Alert>}
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={() => setClosing(null)}>Keep position</Button>
          <Button
            variant="danger"
            disabled={busy}
            onClick={() => {
              if (!closing) return;
              setBusy(true);
              setError(null);
              apiClient.positions
                .close({ runtimeId: closing.runtimeId, instrumentId: closing.instrumentId })
                .then(
                  () => {
                    setClosing(null);
                    onChanged();
                  },
                  (e: unknown) => setError(errorText(e, 'Could not close the position.')),
                )
                .finally(() => setBusy(false));
            }}
          >
            {busy ? 'Sending…' : 'Close position'}
          </Button>
        </div>
      </Dialog>
    </section>
  );
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

export function ExecutionView({
  prefs,
  strategies,
  instruments,
  accounts,
}: {
  prefs: DisplayPreferences;
  /** Every account, for the Account buttons (N309): each with its label and PAPER or LIVE. */
  accounts: { id: string; nickname: string; mode: 'paper' | 'live'; on: boolean }[];
  strategies: { id: string; name: string; labNumber: string | null }[];
  instruments: { id: string; symbol: string }[];
}) {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  // The address is the filter bar's only state (brief v0.3 §3.2): read on every render,
  // so the URL, the chips, the counts and the rows always describe the same set.
  const query = searchParams.toString();
  const params = useMemo(() => new URLSearchParams(query), [query]);
  const urlFilters = useMemo(() => parseOrderFilters((k) => params.get(k) ?? undefined), [params]);
  const tab = tabOf(pathname);
  const phone = usePhone();
  const todayNow = todayIn(prefs.timeZone);
  const linkFiltered = hasLinkFilters(params);
  const filters = urlFilters;
  const dateParam = params.get(BAR_PARAMS.date);
  const bar: BarState = {
    filters,
    status: strategyStatusOf(params.get(BAR_PARAMS.status)),
    activeToday: params.get(BAR_PARAMS.active) === 'today',
    allTime: dateParam === 'all',
    // Orders open on the past 24 hours when the link names no filter (brief O2, N502).
    // The bar shows that range at once, not only after the address catches up with it.
    last24h: dateParam === '24h' || (tab === 'orders' && !linkFiltered),
  };
  // A hand-written From or To wins over the rolling window.
  const rolling = bar.last24h && !filters.from && !filters.to;
  const started = params.get('started') ?? undefined;
  const today = todayNow;
  // The 24h default is also written into the address, so a refresh or a shared
  // link shows the same.
  // A run filter names its strategy itself; both together would show nothing if they differed.
  const ordersFilters = useMemo<OrderFilters>(
    () => (urlFilters.runtimeId ? { ...urlFilters, strategyId: undefined } : urlFilters),
    [urlFilters],
  );
  const [openId, setOpenId] = useState<string | null>(null);
  const [runtimeView, chooseView] = useRuntimeView();
  const [runDetail, setRunDetail] = useState<RunDetailRequest | null>(null);
  const data = useOrders(ordersFilters, prefs.timeZone, rolling);
  // Stopped runs come from the server a page at a time (brief v0.2 §3.6): the
  // execution status itself lists only runs that are on or still have working orders.
  const stoppedView = tab === 'strategies' && bar.status === 'stopped';
  const stopped = useStoppedRuns(
    stoppedView
      ? {
          accountId: filters.accountId,
          strategyId: filters.runtimeId ? undefined : filters.strategyId,
          runtimeId: filters.runtimeId,
          type: filters.type,
        }
      : null,
    data.version,
  );
  const symbols = useMemo(() => new Map(instruments.map((i) => [i.id, i.symbol])), [instruments]);

  /** The address for these bar settings, keeping `started` (the just-started highlight). */
  const searchFor = (next: BarState) => {
    const out = new URLSearchParams(filtersToSearch(next.filters, params).slice(1));
    if (next.status) out.set(BAR_PARAMS.status, next.status);
    if (next.activeToday) out.set(BAR_PARAMS.active, 'today');
    if (!next.filters.from && !next.filters.to) {
      if (next.last24h) out.set(BAR_PARAMS.date, '24h');
      else if (next.allTime) out.set(BAR_PARAMS.date, 'all');
    }
    const qs = out.toString();
    return qs ? `?${qs}` : '';
  };
  const apply = (change: BarChange): BarState => ({
    filters: { ...filters, page: undefined, ...change.filters },
    status: 'status' in change ? change.status : bar.status,
    activeToday: change.activeToday ?? bar.activeToday,
    allTime: change.allTime ?? bar.allTime,
    last24h: change.last24h ?? bar.last24h,
  });
  // Each bar change is a history entry, so Back and Forward retrace it (brief §3.2).
  // Next.js keeps its search parameters in step with the native history calls.
  const change = (c: BarChange) =>
    window.history.pushState(null, '', `${pathname}${searchFor(apply(c))}`);
  const set = (patch: Partial<OrderFilters>) => change({ filters: patch });
  /** A list's column filters, in the address under `prefix.`, back on page 1 (brief v0.2 §1). */
  const columnFilters = (prefix: string) => filtersFromParams(params, prefix);
  const setColumnFilters = (prefix: string, next: ColumnFilters) => {
    const out = filtersToParams(new URLSearchParams(window.location.search), prefix, next);
    out.delete(FILTER_PARAMS.page);
    const qs = out.toString();
    window.history.pushState(null, '', `${pathname}${qs ? `?${qs}` : ''}`);
  };
  useEffect(() => {
    if (tab === 'orders' && !linkFiltered) {
      window.history.replaceState(null, '', `${pathname}${searchFor(bar)}`);
    }
  }, [tab, linkFiltered]);
  /** Another tab, with these settings. */
  const goTo = (to: ExecutionTab, next: BarState = bar) =>
    router.push(executionPath(to, searchFor(next)));
  /** The drill-in (brief §3.3): this run's orders, at all dates. */
  const drillToOrders = (r: RuntimeSummaryDto) =>
    goTo('orders', {
      ...bar,
      filters: {
        ...filters,
        runtimeId: r.id,
        strategyId: undefined,
        cycleId: undefined,
        from: undefined,
        to: undefined,
        page: undefined,
      },
      allTime: false,
      last24h: false,
    });
  /** The Positions row action: this strategy's positions, earlier runs' leftovers included. */
  const drillToPositions = (r: RuntimeSummaryDto) =>
    goTo('positions', {
      ...bar,
      filters: {
        ...filters,
        strategyId: r.strategyId ?? undefined,
        runtimeId: undefined,
        cycleId: undefined,
        page: undefined,
      },
    });

  // Counts and empty states are shown only for a read that answers these filters and
  // while live updates are on: a read still in flight, or a dropped connection (a
  // restart), must never read as "no orders" (Yong, 2026-12-02).
  const settled = data.current && data.live === 'live';
  const counts = settled ? data.list?.counts : undefined;
  // A page past the end (orders moved on, or an old link) goes back to the first.
  const pastEnd = Boolean(
    tab === 'orders' && filters.page && settled && data.list?.orders.length === 0,
  );
  useEffect(() => {
    if (pastEnd) {
      window.history.replaceState(
        null,
        '',
        `${pathname}${searchFor({ ...bar, filters: { ...filters, page: undefined } })}`,
      );
    }
  }, [pastEnd]);

  // The strategy a run filter belongs to, so the dropdown and chip name it (brief §3.3):
  // from the loaded runs or rows, else looked up for a run no list holds (a stopped one).
  const runStrategyKnown =
    data.status?.runtimes.find((r) => r.id === filters.runtimeId)?.strategyId ??
    data.list?.orders.find((o) => o.runtimeId === filters.runtimeId)?.strategyId ??
    data.positions?.find((p) => p.runtimeId === filters.runtimeId)?.strategyId;
  const [lookedUp, setLookedUp] = useState<{ runtimeId: string; strategyId: string | null }>();
  useEffect(() => {
    const id = filters.runtimeId;
    if (!id || runStrategyKnown || !data.list || lookedUp?.runtimeId === id) return;
    let live = true;
    fetch(`/api/v1/execution/runtimes/${encodeURIComponent(id)}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ strategyId: string | null }>) : null))
      .then((run) => live && setLookedUp({ runtimeId: id, strategyId: run?.strategyId ?? null }))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [filters.runtimeId, runStrategyKnown, data.list, lookedUp?.runtimeId]);
  const runStrategyId =
    runStrategyKnown ??
    (lookedUp?.runtimeId === filters.runtimeId ? lookedUp?.strategyId : undefined) ??
    undefined;
  const shownStrategyId = filters.runtimeId ? runStrategyId : filters.strategyId;
  const strategyName = (id: string | undefined) => {
    const s = strategies.find((x) => x.id === id);
    return s ? (s.labNumber ? `${s.labNumber} ${s.name}` : s.name) : undefined;
  };

  // The bar's filters, as they apply to runs and positions (account, type, strategy, run).
  const inAccount = (accountId: string | null) =>
    !filters.accountId || accountId === filters.accountId;
  const ofType = (r: { category: string }) => !filters.type || r.category === filters.type;
  const ofStrategy = (r: { strategyId: string | null; runtimeId: string }) =>
    filters.runtimeId
      ? r.runtimeId === filters.runtimeId
      : !filters.strategyId || r.strategyId === filters.strategyId;
  const todaySession = data.status?.todaySession ?? '';
  const baseRuntimes = stoppedView
    ? stopped.current
      ? stopped.data?.runtimes
      : undefined
    : data.status?.runtimes;
  const status = data.status &&
    baseRuntimes && {
      ...data.status,
      runtimes: baseRuntimes.filter(
        (r) =>
          inAccount(r.accountId) &&
          ofType(r) &&
          ofStrategy({ strategyId: r.strategyId, runtimeId: r.id }) &&
          (!bar.status || runtimeShownStatus(r) === bar.status) &&
          (!bar.activeToday || activeToday(r, todaySession)),
      ),
    };
  const positions =
    data.positions?.filter((p) => inAccount(p.accountId) && ofType(p) && ofStrategy(p)) ?? null;
  // Each tab's count is what it would show if clicked now (brief v0.3 §3.1).
  const tabCounts: Record<ExecutionTab, number | undefined> = {
    strategies: status?.runtimes.filter((r) => runtimeShownStatus(r) === 'running').length,
    // Every working order, whatever the dates or other filters (N502); the filtered
    // counts stay in the Status choice.
    orders:
      data.live === 'live' && data.status
        ? data.status.runtimes.reduce((n, r) => n + r.workingOrders, 0)
        : undefined,
    positions: positions?.length,
    cycles: undefined,
  };
  const tabHints: Record<ExecutionTab, string> = {
    strategies: 'running',
    orders: 'working',
    positions: 'open',
    cycles: 'cycles',
  };

  // Every bar filter that applies to this tab, as a removable chip (brief §3.2).
  const chips: Chip[] = [];
  const account = accounts.find((a) => a.id === filters.accountId);
  if (account)
    chips.push({
      key: 'account',
      label: accountText(account.nickname, account.mode),
      clear: { filters: { accountId: undefined } },
    });
  if (filters.type)
    chips.push({
      key: 'type',
      label: STRATEGY_CATEGORY_LABELS[filters.type],
      clear: { filters: { type: undefined } },
    });
  if (filters.runtimeId) {
    const name = strategyName(runStrategyId);
    chips.push({
      key: 'run',
      label: name ? `${name} (this run)` : 'One run',
      clear: { filters: { runtimeId: undefined, cycleId: undefined } },
    });
  } else if (filters.strategyId)
    chips.push({
      key: 'strategy',
      label: strategyName(filters.strategyId) ?? 'One strategy',
      clear: { filters: { strategyId: undefined } },
    });
  if (tab === 'strategies') {
    if (bar.status)
      chips.push({
        key: 'status',
        label: STRATEGY_STATUSES.find((s) => s.value === bar.status)?.label ?? bar.status,
        clear: { status: undefined },
      });
    if (bar.activeToday)
      chips.push({ key: 'active', label: 'Active today', clear: { activeToday: false } });
  }
  if (tab === 'orders') {
    if (filters.cycleId)
      chips.push({ key: 'cycle', label: 'One cycle', clear: { filters: { cycleId: undefined } } });
    if (filters.view !== 'all')
      chips.push({
        key: 'view',
        label: VIEW_LABELS[filters.view],
        clear: { filters: { view: 'all' } },
      });
    const preset = presetOf(filters, today);
    if (rolling)
      chips.push({
        key: 'date',
        label: 'Past 24 hours',
        clear: { allTime: true, last24h: false },
      });
    else if (filters.from || filters.to)
      chips.push({
        key: 'date',
        label:
          preset === 'custom'
            ? `${filters.from ?? '…'} to ${filters.to ?? 'now'}`
            : (DATE_PRESETS.find((p) => p.id === preset)?.title ?? ''),
        clear: { filters: { from: undefined, to: undefined }, allTime: true, last24h: false },
      });
    if (filters.phase)
      chips.push({
        key: 'phase',
        label: PHASE_LABELS[filters.phase],
        clear: { filters: { phase: undefined } },
      });
    if (filters.instrumentId)
      chips.push({
        key: 'asset',
        label: symbols.get(filters.instrumentId) ?? 'One instrument',
        clear: { filters: { instrumentId: undefined } },
      });
  }

  if (tab === 'cycles' && (filters.from || filters.to))
    chips.push({
      key: 'date',
      label: `${filters.from ?? '…'} to ${filters.to ?? 'now'}`,
      clear: { filters: { from: undefined, to: undefined } },
    });

  const when = (iso: string | null) =>
    iso
      ? formatDateTime(iso, prefs, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          second: '2-digit',
        })
      : '—';
  return (
    <>
      {/* The three sections as tabs (brief v0.3 §3.1), standing in for the page heading
          (N484); the mode, feed and kill switch sit at the row's end. */}
      <PageTabs
        title="Execution"
        label="Execution"
        className="!mb-4"
        phoneHideTabs
        actions={
          phone ? (
            // Phones: dates, accounts and the rest are in the filter row and sheet below.
            <span role="status" className="sr-only">
              {data.live === 'live' ? 'Live updates On' : LIVE_TEXT[data.live]}
            </span>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              {tab === 'orders' && <DateRangeButtons state={bar} today={today} onChange={change} />}
              <AccountButtons accounts={accounts} value={filters.accountId} onChange={change} />
              {tab === 'strategies' && (
                <RuntimeViewSwitch view={runtimeView} onChoose={chooseView} />
              )}
              {/* Orders keeps the row to dates and accounts (N494): the feed state is read out to
                screen readers only, and the kill switch stays on Strategies and Positions. */}
              <span
                role="status"
                className={cx('text-sm text-ink-muted', tab === 'orders' && 'sr-only')}
                title="The page refreshes on its own as orders, fills and prices change; no need to reload"
              >
                {data.live === 'live' ? (
                  <>
                    {/* N487: the state in bold, highlighted. */}
                    Live updates{' '}
                    <strong className="rounded bg-ok-soft px-1.5 py-0.5 font-semibold text-ok">
                      On
                    </strong>
                  </>
                ) : (
                  LIVE_TEXT[data.live]
                )}
              </span>
              {tab !== 'orders' && (
                <KillSwitchButton status={data.status} onChanged={data.refresh} />
              )}
            </div>
          )
        }
      >
        {EXECUTION_TABS.map((t) => {
          const active = tab === t.id;
          const n = tabCounts[t.id];
          return (
            <li key={t.id}>
              <Link
                href={executionPath(
                  t.id,
                  searchFor({ ...bar, filters: { ...filters, page: undefined } }),
                )}
                aria-current={active ? 'page' : undefined}
                className={cx(pageTabClass, active && pageTabActiveClass)}
              >
                {t.label}
                {/* No count beside the tab names (N495); screen readers still hear it. */}
                {n !== undefined && (
                  <span className="sr-only">
                    {' '}
                    {n} {tabHints[t.id]}
                  </span>
                )}
              </Link>
            </li>
          );
        })}
      </PageTabs>
      {phone ? (
        <PhoneExecutionFilters
          tab={tab}
          state={bar}
          today={today}
          onChange={change}
          accounts={accounts}
          strategies={strategies}
          instruments={instruments}
          shownStrategyId={shownStrategyId}
          counts={counts}
          chips={chips}
          onBack={
            tab === 'orders' && filters.runtimeId && window.history.length > 1
              ? () => router.back()
              : undefined
          }
        />
      ) : (
        <ExecutionFilterBar
          tab={tab}
          state={bar}
          onChange={change}
          strategies={strategies}
          instruments={instruments}
          shownStrategyId={shownStrategyId}
          counts={counts}
          chips={chips}
        />
      )}
      {/* Account monitoring (N472): a shortfall or halt, where orders are watched. */}
      <AccountStatusLine accountId={filters.accountId} />
      {data.status && (
        <ExecutionBanner status={data.status} when={(iso) => when(iso)} onChanged={data.refresh} />
      )}
      {data.error && (
        <div className="mb-4">
          <Alert>{data.error}</Alert>
        </div>
      )}
      {stoppedView && stopped.error && (
        <div className="mb-4">
          <Alert>{stopped.error}</Alert>
        </div>
      )}
      {tab === 'strategies' &&
        status &&
        (stoppedView && stopped.data?.total === 0 ? (
          <EmptyState icon={<OrdersIcon />} title="No stopped runs">
            No stopped run matches these filters. A run shows here once it is stopped.
          </EmptyState>
        ) : !stoppedView && data.status?.runtimes.length === 0 ? (
          <EmptyState icon={<OrdersIcon />} title="No strategies in execution">
            Strategies appear here once they run on paper. Build and test one in the Strategy Lab,
            then start it from its Back Test panel.
          </EmptyState>
        ) : (
          <Runtimes
            columnFilters={columnFilters('st')}
            onColumnFilters={(f) => setColumnFilters('st', f)}
            phone={phone}
            view={runtimeView}
            status={status}
            highlight={started}
            when={(iso) => when(iso)}
            whenShort={(iso) =>
              formatDateTime(iso, prefs, {
                month: 'short',
                day: 'numeric',
                hour: 'numeric',
                minute: '2-digit',
              })
            }
            onOrders={drillToOrders}
            onPositions={drillToPositions}
            onDetail={setRunDetail}
            paging={
              stoppedView
                ? {
                    page: pageFrom(filters.page),
                    onPage: (p) => set({ page: p > 1 ? String(p) : undefined }),
                  }
                : undefined
            }
          />
        ))}
      {tab === 'orders' && (
        <OrdersTab
          phone={phone}
          filters={filters}
          set={set}
          data={data}
          when={when}
          scoped={Boolean(filters.runtimeId || filters.cycleId)}
          settled={settled}
          filtered={Boolean(
            rolling ||
            ordersFilters.from ||
            ordersFilters.to ||
            ordersFilters.accountId ||
            ordersFilters.type ||
            ordersFilters.strategyId ||
            ordersFilters.phase ||
            ordersFilters.instrumentId,
          )}
          onOpen={setOpenId}
        />
      )}
      {tab === 'positions' && positions && (
        <Positions phone={phone} positions={positions} when={when} onChanged={data.refresh} />
      )}
      {tab === 'cycles' && (
        <CyclesTab
          ask={{
            strategyId: filters.runtimeId ? undefined : filters.strategyId,
            runtimeId: filters.runtimeId,
            accountId: filters.accountId,
            type: filters.type,
            from: filters.from,
            to: filters.to,
            mode: account?.mode ?? 'paper',
          }}
          version={data.version}
          page={pageFrom(filters.page)}
          onPage={(p) => set({ page: p > 1 ? String(p) : undefined })}
          columnFilters={columnFilters('cy')}
          onColumnFilters={(f) => setColumnFilters('cy', f)}
          when={when}
          prefs={prefs}
        />
      )}
      <RunDetailDialog
        request={runDetail}
        when={when}
        onClose={() => setRunDetail(null)}
        onOpenOrder={setOpenId}
      />
      <OrderDrawer
        orderId={openId}
        version={data.version}
        prefs={prefs}
        symbols={symbols}
        onClose={() => setOpenId(null)}
        onChanged={data.refresh}
      />
    </>
  );
}

/** The Orders tab's list; its views, dates and other filters are in the bar (brief §3.2). */
function OrdersTab({
  filters,
  set,
  data,
  when,
  scoped,
  filtered,
  onOpen,
  phone,
  settled,
}: {
  phone: boolean;
  /** The list answers these filters and live updates are on (see the page). */
  settled: boolean;
  filters: OrderFilters;
  set: (patch: Partial<OrderFilters>) => void;
  data: OrdersData;
  when: (iso: string | null) => string;
  scoped: boolean;
  /** Any filter but the view: an empty list then means "none match", not "none yet". */
  filtered: boolean;
  onOpen: (id: string) => void;
}) {
  return (
    <section aria-labelledby="orders-heading">
      <h2 id="orders-heading" className="sr-only">
        Orders
      </h2>
      <div id="orders-table-top" />
      {!data.list || !data.current ? (
        <p className="text-sm" role="status">
          Loading orders…
        </p>
      ) : !settled && data.list.orders.length === 0 && data.list.scheduled.length === 0 ? (
        // The connection dropped (a restart, a network change): say so rather than
        // "no orders" until it is back and the list has been read again.
        <p className="text-sm" role="status">
          {LIVE_TEXT[data.live]} Orders show once live updates are on.
        </p>
      ) : data.list.counts.all === 0 && data.list.counts.scheduled === 0 && !scoped && !filtered ? (
        <EmptyState icon={<OrdersIcon />} title="No orders yet">
          Orders appear here once a strategy is running on paper. Build and test a strategy in the
          Strategy Lab, then start it from its Back Test panel.
        </EmptyState>
      ) : (
        <div className="space-y-4">
          {data.list.scheduled.length > 0 && (
            <section aria-labelledby="scheduled-heading">
              <h2 id="scheduled-heading" className="mb-2 text-sm font-semibold">
                Waiting on timing
              </h2>
              {phone ? (
                <ScheduledCards rows={data.list.scheduled} when={when} />
              ) : (
                <ScheduledTable rows={data.list.scheduled} when={when} />
              )}
            </section>
          )}
          {filters.view !== 'scheduled' &&
            (data.list.orders.length === 0 ? (
              <p className="text-sm text-ink-muted">No orders match these filters.</p>
            ) : (
              <>
                {phone ? (
                  <OrderCards
                    orders={data.list.orders}
                    when={when}
                    onOpen={onOpen}
                    onCycle={(o) => set({ runtimeId: o.runtimeId, cycleId: o.cycleId })}
                  />
                ) : (
                  <OrdersTable
                    orders={data.list.orders}
                    sort={filters.sort}
                    dir={filters.dir}
                    onSort={(sort, dir) => set({ sort, dir })}
                    when={when}
                    onOpen={onOpen}
                    onCycle={(o) => set({ runtimeId: o.runtimeId, cycleId: o.cycleId })}
                  />
                )}
                <Pager
                  page={pageFrom(filters.page)}
                  total={data.list.counts[filters.view]}
                  noun="orders"
                  onPage={(p) => {
                    set({ page: p > 1 ? String(p) : undefined });
                    document
                      .getElementById('orders-table-top')
                      ?.scrollIntoView({ block: 'start', behavior: 'smooth' });
                  }}
                />
              </>
            ))}
          {filters.view === 'scheduled' && data.list.scheduled.length === 0 && (
            <p className="text-sm text-ink-muted">No legs are waiting on timing.</p>
          )}
        </div>
      )}
    </section>
  );
}
