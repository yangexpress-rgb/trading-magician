'use client';

import type { CycleExitChecksDto, OrderRowDto, PerformanceTradeDto } from '@tm/contracts';
import {
  CONTEXT_INSTRUMENT_ID,
  formatDateTime,
  nyDate,
  type ConditionNode,
  type DisplayPreferences,
  type UnderlyingNow,
} from '@tm/domain';
import { Alert, Badge, Button, Dialog, Table, Td, Th } from '@tm/ui';
import { DataTable } from '@/components/list/data-table';
import { useListLayout } from '@/components/list/list-layouts';
import { dayIn, viewRows, type ColumnFilters, type ListColumn } from '@/lib/list-table';
import { usePhone } from '@/lib/phone';
import Link from 'next/link';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { AccountLabel } from '@/components/accounts/account-label';
import { Signed } from '@/components/signed';
import { apiClient } from '@/lib/api-client';
import { formatDay, formatMoney, formatPct, formatSignedMoney } from '@/lib/backtest-text';
import {
  CAMPAIGN_END,
  assetText,
  daysHeldText,
  entryPrice,
  entryQuantityText,
  entryText,
  exitPrice,
  exitQuantityText,
  exitText,
  optionReturnLines,
  reasonText,
  priceKind,
  recordStatus,
  signedPriceText,
  singleInstrument,
  structureText,
  totalCost,
  totalProceeds,
} from '@/lib/cycle-records';
import { formatPrice, ORDER_STATE, PHASE_LABELS } from '@/lib/order-text';
import { conditionCheckLines, SIDE_LABELS } from '@/lib/strategy-text';
import { Ticker } from '@/components/ticker/ticker';
import {
  ladderParts,
  netValue,
  nowStampText,
  nowValue,
  openNow,
  openReturnBasisText,
  returnValue,
  underlyingStampText,
} from '@/lib/cycle-now-text';
import { strategyExecutionPath } from '@/lib/execution-tabs';

/**
 * One live cycle record per row (cycle-records brief v0.2 §3.1): what was
 * traded, entry and exit with their fills, days held, net P/L, return and how
 * it ended (§3.2). Used by the strategy page's Trades, Execution › Cycles and
 * Performance › Trades, all from the same cycle-trades computation. Details
 * opens the whole record with the cycle's own orders.
 */
/** The Cycles registry (list layouts brief v0.2 §3): every column a cycle record can show. */
export function cycleColumns({
  showStrategy,
  showRun,
  prefs,
  onDetails,
}: {
  showStrategy: boolean;
  showRun: boolean;
  prefs: DisplayPreferences;
  onDetails: (t: PerformanceTradeDto) => void;
}): ListColumn<PerformanceTradeDto>[] {
  const ms = (iso: string | null) => (iso ? Date.parse(iso) : null);
  const day = (iso: string | null) => (iso ? dayIn(iso, prefs.timeZone) : null);
  const money = (v: string | null) => (v === null ? null : Number(v));
  const all: (ListColumn<PerformanceTradeDto> | false)[] = [
    showStrategy && {
      id: 'number',
      label: 'Number',
      cellClassName: 'whitespace-nowrap font-mono text-xs',
      // The number opens the strategy's execution page (N615), as in Execution › Strategies.
      cell: (t) =>
        t.strategyNumber ? (
          <Link
            href={strategyExecutionPath(t.strategyId)}
            title={`${t.strategyNumber}: positions, cycles and results`}
            className="underline"
          >
            {t.strategyNumber}
          </Link>
        ) : (
          '—'
        ),
      sortValue: (t) => t.strategyNumber,
      filter: { kind: 'values', value: (t) => t.strategyNumber },
    },
    showStrategy && {
      id: 'strategy',
      label: 'Strategy',
      width: 256,
      cellClassName: 'font-medium',
      cell: (t) => (
        <div className="truncate whitespace-nowrap" title={t.strategyName}>
          {t.strategyName}
        </div>
      ),
      sortValue: (t) => t.strategyName,
      filter: { kind: 'values', value: (t) => t.strategyName },
    },
    {
      id: 'version',
      label: 'Version',
      numeric: true,
      cell: (t) => t.versionNo,
      sortValue: (t) => t.versionNo,
      filter: { kind: 'number', value: (t) => t.versionNo },
    },
    {
      id: 'cycle',
      label: 'Cycle',
      numeric: true,
      cell: (t) => t.seq,
      sortValue: (t) => t.seq,
      filter: { kind: 'number', value: (t) => t.seq },
    },
    showRun && {
      id: 'runStarted',
      label: 'Run started',
      cellClassName: 'whitespace-nowrap',
      cell: (t) => formatDay(nyDate(new Date(t.runStartedAt))),
      sortValue: (t) => ms(t.runStartedAt),
      filter: { kind: 'date', value: (t) => nyDate(new Date(t.runStartedAt)) },
    },
    showRun && {
      id: 'account',
      label: 'Account',
      width: 224,
      cell: (t) => (
        <div className="truncate whitespace-nowrap" title={t.legs[0]?.accountName}>
          {t.legs[0] ? <AccountLabel name={t.legs[0].accountName} mode={t.mode} oneLine /> : '—'}
        </div>
      ),
      sortValue: (t) => t.legs[0]?.accountName ?? null,
      filter: { kind: 'values', value: (t) => t.legs[0]?.accountName ?? null },
    },
    {
      id: 'asset',
      label: 'Asset',
      cellClassName: 'text-content',
      cell: (t) => (
        <>
          {/* Each ticker opens its pop-up (N659); an option cycle opens its underlying. */}
          <div>
            {t.option?.underlying ? (
              <Ticker symbol={t.option.underlying} />
            ) : (
              <AssetTickers trade={t} />
            )}
          </div>
          {t.option && (
            <div className="whitespace-nowrap text-xs text-ink-muted">
              {structureText(t.option)}
            </div>
          )}
        </>
      ),
      sortValue: (t) => t.option?.underlying ?? assetText(t),
      filter: { kind: 'values', value: (t) => t.option?.underlying ?? assetText(t) },
    },
    {
      // N678: the price ladder gets its own column after Asset (Yong 2026-12-10).
      id: 'evaluation',
      label: 'Evaluation',
      cellClassName: 'text-content',
      cell: (t) => <LadderLine trade={t} prefs={prefs} />,
    },
    {
      id: 'entryQuantity',
      label: 'Entry quantity',
      numeric: true,
      cellClassName: 'text-content',
      cell: (t) => entryQuantityText(t),
      sortValue: (t) => entryQuantityText(t),
    },
    {
      id: 'entryDate',
      label: 'Entry date',
      cellClassName: 'whitespace-nowrap',
      cell: (t) => dateText(t.openedAt, prefs),
      sortValue: (t) => ms(t.openedAt),
      filter: { kind: 'date', value: (t) => day(t.openedAt) },
    },
    {
      id: 'entryTime',
      label: 'Entry time',
      cellClassName: 'whitespace-nowrap',
      cell: (t) => timeText(t.openedAt, prefs),
      sortValue: (t) => ms(t.openedAt),
    },
    {
      id: 'entryPrice',
      label: 'Entry price',
      numeric: true,
      cell: (t) => <PriceCell price={entryPrice(t)} kind={priceKind(t, entryPrice(t))} />,
      sortValue: (t) => entryPrice(t),
      filter: { kind: 'number', value: (t) => entryPrice(t) },
    },
    {
      // N675: the live counterpart of Exit price, same units and sign.
      id: 'now',
      label: 'Now',
      numeric: true,
      cell: (t) => <NowCell trade={t} prefs={prefs} />,
      sortValue: (t) => nowValue(t),
      filter: { kind: 'number', value: (t) => nowValue(t) },
    },
    {
      id: 'exitQuantity',
      label: 'Exit quantity',
      numeric: true,
      cellClassName: 'text-content',
      cell: (t) => <ExitQuantityCell trade={t} />,
      sortValue: (t) => exitQuantityText(t),
    },
    {
      id: 'exitDate',
      label: 'Exit date',
      cellClassName: 'whitespace-nowrap',
      cell: (t) => dateText(t.closedAt, prefs),
      sortValue: (t) => ms(t.closedAt),
      filter: { kind: 'date', value: (t) => day(t.closedAt) },
    },
    {
      id: 'exitTime',
      label: 'Exit time',
      cellClassName: 'whitespace-nowrap',
      cell: (t) => timeText(t.closedAt, prefs),
      sortValue: (t) => ms(t.closedAt),
    },
    {
      id: 'exitPrice',
      label: 'Exit price',
      numeric: true,
      cell: (t) => <PriceCell price={exitPrice(t)} kind={priceKind(t, exitPrice(t))} />,
      sortValue: (t) => exitPrice(t),
      filter: { kind: 'number', value: (t) => exitPrice(t) },
    },
    {
      id: 'held',
      label: 'Held',
      numeric: true,
      cell: (t) => daysHeldText(t.daysHeld),
      sortValue: (t) => t.daysHeld,
      filter: { kind: 'number', value: (t) => t.daysHeld },
    },
    {
      id: 'fees',
      label: 'Fees',
      numeric: true,
      cell: (t) =>
        t.fees === null ? <span className="text-ink-muted">—</span> : formatMoney(t.fees),
      sortValue: (t) => money(t.fees),
      filter: { kind: 'number', value: (t) => money(t.fees) },
    },
    {
      id: 'net',
      label: 'Net P/L',
      numeric: true,
      cell: (t) => <NetCell trade={t} />,
      sortValue: (t) => netValue(t),
      filter: { kind: 'number', value: (t) => netValue(t), pnl: true },
    },
    {
      id: 'return',
      label: 'Return',
      numeric: true,
      cellClassName: 'whitespace-normal',
      cell: (t) => <ReturnCell trade={t} />,
      sortValue: (t) => returnValue(t),
      filter: { kind: 'number', value: (t) => returnValue(t), pnl: true },
    },
    {
      id: 'reason',
      label: 'Reason',
      width: 224,
      cell: (t) => {
        const reason = reasonText(t);
        return (
          <div className="truncate whitespace-nowrap" title={reason}>
            {reason}
          </div>
        );
      },
      sortValue: (t) => reasonText(t),
      filter: { kind: 'values', value: (t) => reasonText(t) },
    },
    {
      id: 'details',
      label: 'Details',
      header: <span className="sr-only">Details</span>,
      cell: (t) => (
        <button
          type="button"
          className="whitespace-nowrap text-sm underline"
          onClick={() => onDetails(t)}
        >
          Details
          <span className="sr-only">
            {' '}
            of {t.strategyName} cycle {t.seq}
          </span>
        </button>
      ),
    },
  ];
  return all.filter((c): c is ListColumn<PerformanceTradeDto> => c !== false);
}

/**
 * One live cycle record per row (cycle-records brief v0.2 §3.1): what was
 * traded, entry and exit with their fills, days held, net P/L, return and how
 * it ended (§3.2). Used by the strategy page's Trades, Execution › Cycles and
 * Performance › Trades, all from the same cycle-trades computation. Details
 * opens the whole record with the cycle's own orders. Drawn from the Cycles
 * registry: every row is filtered and sorted before the page is cut.
 */
export function CycleRecords({
  trades,
  when,
  label = 'Trades',
  showStrategy = true,
  showRun = true,
  prefs,
  page,
  pageSize,
  footer,
  filters,
  onFilters,
  columnTools = false,
  rememberAs,
  layoutList,
}: {
  trades: PerformanceTradeDto[];
  /** Shown a page at a time: every cycle is here, sorted and filtered as a whole first. */
  page?: number | undefined;
  pageSize?: number | undefined;
  /** Under the table, given how many cycles the column filters keep (the pager). */
  footer?: ((total: number) => ReactNode) | undefined;
  when: (iso: string | null) => string;
  /** The viewer's zone and locale, for the Entry and Exit date and time columns. */
  prefs: DisplayPreferences;
  label?: string;
  /** Number and strategy name columns; off on a strategy's own page. */
  showStrategy?: boolean;
  /** The run and account each cycle belongs to. */
  showRun?: boolean;
  /** Column filters kept by the page (its address). */
  filters?: ColumnFilters | undefined;
  onFilters?: ((filters: ColumnFilters) => void) | undefined;
  /** Funnels, double-click filters and width handles (the layouts pilot: Execution › Cycles). */
  columnTools?: boolean;
  /** Where the sort is remembered; the label without one. */
  rememberAs?: string | undefined;
  /** The list id saved layouts are kept under (N590); no Layout button without one. */
  layoutList?: string | undefined;
}) {
  const [open, setOpen] = useState<PerformanceTradeDto | null>(null);
  const columns = useMemo(
    () => cycleColumns({ showStrategy, showRun, prefs, onDetails: setOpen }),
    [showStrategy, showRun, prefs],
  );
  const [ownFilters, setOwnFilters] = useState<ColumnFilters>({});
  const pageFilters = filters ?? ownFilters;
  const setPageFilters = onFilters ?? setOwnFilters;
  const { ready, layout, onWidth, sort, onSort, toolbar } = useListLayout(layoutList, columns, {
    filters: pageFilters,
    onFilters: setPageFilters,
  });
  // On phones the cycles are cards (N682), filtered, sorted and paged as the table would be.
  const phone = usePhone();
  const today = dayIn(new Date(), prefs.timeZone);
  const cards = useMemo(
    () =>
      phone ? viewRows(trades, columns, pageFilters, sort ?? [], today, page, pageSize) : null,
    [phone, trades, columns, pageFilters, sort, today, page, pageSize],
  );
  // The list waits for the saved layouts, so it never opens in the wrong one first.
  if (!ready) return <p className="text-sm text-ink-muted">Loading layout…</p>;
  if (cards)
    return (
      <>
        <CycleCards
          label={label}
          trades={cards.shown}
          prefs={prefs}
          showStrategy={showStrategy}
          onDetails={setOpen}
        />
        {footer?.(cards.total)}
        <CycleRecordDialog trade={open} when={when} onClose={() => setOpen(null)} />
      </>
    );
  return (
    <>
      <DataTable
        label={label}
        columns={columns}
        rows={trades}
        rowKey={(t) => t.cycleId}
        page={page}
        pageSize={pageSize}
        footer={footer}
        filters={pageFilters}
        onFilters={setPageFilters}
        today={today}
        rememberAs={rememberAs}
        columnTools={columnTools}
        layout={layout}
        onWidth={onWidth}
        sort={sort}
        onSort={onSort}
        toolbar={toolbar}
        phoneStack
      />
      <CycleRecordDialog trade={open} when={when} onClose={() => setOpen(null)} />
    </>
  );
}

/**
 * The cycles as cards on phones (N682), like Execution's other phone cards:
 * asset and status, strategy, entry, now or exit, net P/L and return, the
 * price ladder for an open options cycle, and Details for the whole record.
 */
export function CycleCards({
  label,
  trades,
  prefs,
  showStrategy,
  onDetails,
}: {
  label: string;
  trades: PerformanceTradeDto[];
  prefs: DisplayPreferences;
  showStrategy: boolean;
  onDetails: (t: PerformanceTradeDto) => void;
}) {
  if (trades.length === 0)
    return <p className="text-sm text-ink-muted">No cycle matches these filters.</p>;
  return (
    // Cards fit the screen: lines that never wrap in the table wrap here (N698).
    <ul
      aria-label={label}
      className="min-w-0 space-y-2 [&_.whitespace-nowrap]:whitespace-normal"
      data-phone
    >
      {trades.map((t) => {
        const open = t.closedAt === null;
        const entry = entryPrice(t);
        const exit = exitPrice(t);
        return (
          <li
            key={t.cycleId}
            className="min-w-0 space-y-1 break-words rounded-lg border border-line bg-surface p-3 text-sm"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 font-semibold">
                {t.option?.underlying ? (
                  <Ticker symbol={t.option.underlying} />
                ) : (
                  <AssetTickers trade={t} />
                )}{' '}
                <span className="font-normal text-ink-muted">· cycle {t.seq}</span>
                {t.option && (
                  <div className="text-xs font-normal text-ink-muted">
                    {structureText(t.option)}
                  </div>
                )}
              </div>
              <Badge tone={open ? 'info' : 'neutral'}>{recordStatus(t)}</Badge>
            </div>
            {showStrategy && (
              <p className="truncate text-xs">
                {t.strategyNumber ? (
                  <Link
                    href={strategyExecutionPath(t.strategyId)}
                    className="font-mono underline"
                    title={`${t.strategyNumber}: positions, cycles and results`}
                  >
                    {t.strategyNumber}
                  </Link>
                ) : null}{' '}
                <span title={t.strategyName}>{t.strategyName}</span>
              </p>
            )}
            <p className="text-content">
              Entry{' '}
              <span className="tabular-nums">
                <PriceCell price={entry} kind={priceKind(t, entry)} />
              </span>{' '}
              · {entryQuantityText(t)}
            </p>
            <p className="text-xs text-ink-muted">
              {dateText(t.openedAt, prefs)} {timeText(t.openedAt, prefs)}
            </p>
            {open ? (
              openNow(t) && (
                <div className="text-content">
                  Now <NowCell trade={t} prefs={prefs} />
                </div>
              )
            ) : (
              <>
                <p className="text-content">
                  Exit{' '}
                  <span className="tabular-nums">
                    <PriceCell price={exit} kind={priceKind(t, exit)} />
                  </span>{' '}
                  · held {daysHeldText(t.daysHeld)}
                </p>
                <p className="text-xs text-ink-muted">
                  {dateText(t.closedAt, prefs)} {timeText(t.closedAt, prefs)} · {reasonText(t)}
                </p>
              </>
            )}
            {openNow(t)?.ladder && <LadderLine trade={t} prefs={prefs} />}
            {/* Details sits small at the bottom right, beside the last lines (Yong 2026-12-10, N698). */}
            <div className="flex items-end justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <div className="text-content">
                  Net P/L <NetCell trade={t} />
                </div>
                <div className="text-content">
                  Return <ReturnCell trade={t} />
                </div>
              </div>
              <Button
                size="sm"
                className="shrink-0 !h-8 px-3 text-xs phone:!min-h-8"
                onClick={() => onDetails(t)}
              >
                Details
                <span className="sr-only">
                  {' '}
                  of {t.strategyName} cycle {t.seq}
                </span>
              </Button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** N649: "Entry credit" / "Entry debit" for an options set, "Entry price" otherwise. */
function entryPriceTerm(t: PerformanceTradeDto): string {
  const k = priceKind(t, entryPrice(t));
  return k ? `Entry ${k}` : 'Entry price';
}

/** N649: "Exit credit" / "Exit debit" for an options set, "Exit price" otherwise. */
function exitPriceTerm(t: PerformanceTradeDto): string {
  const k = priceKind(t, exitPrice(t));
  return k ? `Exit ${k}` : 'Exit price';
}

/** Exit quantity: what has closed so far, or Running while nothing has (N649). */
function ExitQuantityCell({ trade: t }: { trade: PerformanceTradeDto }) {
  const qty = exitQuantityText(t);
  if (t.closedAt !== null) return <>{qty ?? '—'}</>;
  return (
    <span className="inline-flex items-center gap-1.5">
      <Badge tone="info">Running</Badge>
      {qty}
    </span>
  );
}

/** Entry/Exit date and time in their own columns (Yong, 2026-12-05). */
function dateText(iso: string | null, prefs: DisplayPreferences): string {
  return iso
    ? formatDateTime(iso, prefs, { year: 'numeric', month: 'short', day: 'numeric' })
    : '—';
}

function timeText(iso: string | null, prefs: DisplayPreferences): string {
  return iso
    ? formatDateTime(iso, prefs, { hour: 'numeric', minute: '2-digit', second: '2-digit' })
    : '—';
}

/** A price as cash flow: money in positive, money out negative. */
function PriceCell({ price, kind }: { price: number | null; kind?: 'credit' | 'debit' | null }) {
  if (price === null) return <span className="text-ink-muted">—</span>;
  return (
    <span className="tabular-nums">
      {signedPriceText(price)}
      {/* N649: an options set's net says what it is, never a bare price. */}
      {kind && <span className="ml-1 text-xs text-ink-muted">{kind}</span>}
    </span>
  );
}

/**
 * NOW (N675): an open cycle's closing cash flow now, in ENTRY PRICE units,
 * with its time and basis under it; "—" for a closed cycle or no usable price.
 */
function NowCell({ trade: t, prefs }: { trade: PerformanceTradeDto; prefs: DisplayPreferences }) {
  const now = openNow(t);
  if (!now) return <span className="text-ink-muted">—</span>;
  const price = now.price === null ? null : Number(now.price);
  return (
    <>
      {price === null ? (
        <span className="text-ink-muted" title={now.note ?? undefined}>
          —
        </span>
      ) : (
        <PriceCell price={price} kind={priceKind(t, price)} />
      )}
      <div className="whitespace-nowrap text-xs text-ink-muted">{nowStampText(now, prefs)}</div>
    </>
  );
}

/**
 * The price ladder under an options cycle's asset (N675, brief §2C), per-share
 * underlying units: Underlying · Strike (distance) · Breakeven (cushion).
 */
function LadderLine({
  trade: t,
  prefs,
}: {
  trade: PerformanceTradeDto;
  prefs: DisplayPreferences;
}) {
  const ladder = openNow(t)?.ladder;
  if (!ladder) return <span className="text-ink-muted">—</span>;
  const stampText = ladder.underlying ? underlyingStampText(ladder.underlying, prefs) : null;
  return (
    <>
      <div className="whitespace-nowrap text-xs text-ink-muted">
        {ladderParts(ladder).map((p, i) => (
          <span key={p.term}>
            {i > 0 && ' · '}
            {p.term} <strong className="font-semibold text-content">{p.value}</strong>
            {p.note && ` (${p.note})`}
          </span>
        ))}
      </div>
      {stampText && (
        <div className="whitespace-nowrap text-[11px] text-ink-muted">Prices as of {stampText}</div>
      )}
    </>
  );
}

/** Return %, on the §4.2 bases for an options cycle (credit kept, max loss, debit paid). */
function ReturnCell({ trade: t }: { trade: PerformanceTradeDto }) {
  const now = openNow(t);
  if (now) {
    // N675: open cycles show the primary basis, so far; closed rows are unchanged.
    if (now.returnPct === null) return <span className="text-ink-muted">—</span>;
    return (
      <>
        <Signed value={now.returnPct}>{formatPct(now.returnPct, true)}</Signed>
        <div className="whitespace-nowrap text-xs text-ink-muted">{openReturnBasisText(now)}</div>
      </>
    );
  }
  if (t.returnPct === null) return <span className="text-ink-muted">—</span>;
  const lines = optionReturnLines(t);
  return (
    <>
      <Signed value={t.returnPct}>{formatPct(t.returnPct, true)}</Signed>
      {lines && (
        <>
          <div className="whitespace-nowrap text-xs text-ink-muted">{lines.basis}</div>
          {lines.extra.map((x) => (
            <div key={x} className="whitespace-nowrap text-xs text-ink-muted">
              {x}
            </div>
          ))}
        </>
      )}
    </>
  );
}

function NetCell({ trade: t }: { trade: PerformanceTradeDto }) {
  const now = openNow(t);
  if (now?.net != null) {
    // N675: open P/L is labelled open, never confusable with a realised figure;
    // a cycle that already banked a sale names the realised part inside it.
    return (
      <span className="whitespace-nowrap">
        <Signed value={now.net}>{formatSignedMoney(now.net)}</Signed>
        <span className="text-xs text-ink-muted">
          {' '}
          · open
          {now.realised !== null && ` (incl. ${formatSignedMoney(now.realised)} realized)`}
        </span>
      </span>
    );
  }
  if (t.net === null) return <span className="text-ink-muted">—</span>;
  return (
    <>
      <Signed value={t.net}>{formatSignedMoney(t.net)}</Signed>
      {t.closedAt === null && <div className="text-xs text-ink-muted">realized so far</div>}
    </>
  );
}

/** The whole record of one cycle, with how it ended and the cycle's own orders. */
export function CycleRecordDialog({
  trade,
  when,
  onClose,
}: {
  trade: PerformanceTradeDto | null;
  when: (iso: string | null) => string;
  onClose: () => void;
}) {
  const [orders, setOrders] = useState<OrderRowDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cycleId = trade?.cycleId;

  useEffect(() => {
    if (!cycleId) return;
    let live = true;
    setOrders(null);
    setError(null);
    apiClient.orders.list({ view: 'all', cycleId, limit: 200 }).then(
      (r) => live && setOrders(r.orders),
      () => live && setError("This cycle's orders could not be loaded. Try again in a moment."),
    );
    return () => {
      live = false;
    };
  }, [cycleId]);

  const t = trade;
  const proceeds = t ? totalProceeds(t) : null;
  return (
    <Dialog
      open={t !== null}
      onClose={onClose}
      title={
        t
          ? `${t.strategyNumber ? `${t.strategyNumber} ` : ''}${t.strategyName} · cycle ${t.seq}`
          : ''
      }
      description="One cycle, Entry to Exit, from its fills. Net P/L is after every fee, as in Performance."
      size="xl"
    >
      {t && (
        <div className="space-y-4">
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            <Item term="Status">
              <Badge tone={t.closedAt ? 'neutral' : 'info'}>{recordStatus(t)}</Badge>
            </Item>
            <Item term="Run">
              Run from {formatDay(nyDate(new Date(t.runStartedAt)))}, version {t.versionNo}
              {t.legs[0] ? ` · ${t.legs[0].accountName}` : ''}
            </Item>
            <Item term="Asset">{assetText(t)}</Item>
            <Item term="Held">{daysHeldText(t.daysHeld)}</Item>
            <Item term="Entry">
              {t.legs.map((l) => (
                <div key={`e-${l.legLabel}-${l.instrumentId}-${l.side}`}>
                  {l.legLabel}: {entryText(l)} = {formatMoney(l.cost)}
                </div>
              ))}
              <div className="text-xs text-ink-muted">
                First fill {when(t.openedAt)} · total cost {formatMoney(totalCost(t))}
              </div>
            </Item>
            <Item term="Exit">
              {proceeds === null ? (
                <span className="text-ink-muted">Nothing closed yet</span>
              ) : (
                <>
                  {t.legs.map((l) => {
                    const line = exitText(l);
                    return line ? (
                      <div key={`x-${l.legLabel}-${l.instrumentId}-${l.side}`}>
                        {l.legLabel}: {line} = {formatMoney(l.proceeds ?? 0)}
                      </div>
                    ) : null;
                  })}
                  <div className="text-xs text-ink-muted">
                    {t.closedAt ? `Last fill ${when(t.closedAt)}` : 'Partly closed'} · total
                    proceeds {formatMoney(proceeds)}
                  </div>
                </>
              )}
            </Item>
            <Item term={entryPriceTerm(t)}>
              {signedPriceText(entryPrice(t))}
              <span className="text-xs text-ink-muted">
                {' '}
                {singleInstrument(t) ? 'per share' : 'net per set'}, as cash flow
              </span>
            </Item>
            <Item term={exitPriceTerm(t)}>{signedPriceText(exitPrice(t))}</Item>
            <Item term="Gross P/L">
              {t.gross === null ? (
                '—'
              ) : (
                <Signed value={t.gross}>{formatSignedMoney(t.gross)}</Signed>
              )}
            </Item>
            <Item term="Fees">{t.fees === null ? '—' : formatMoney(t.fees)}</Item>
            <Item term="Net P/L">
              <NetCell trade={t} />
            </Item>
            {openNow(t) && <OpenNowItems trade={t} when={when} />}
            <Item term="Return">
              {openNow(t) ? (
                <ReturnCell trade={t} />
              ) : t.returnPct === null ? (
                '—'
              ) : t.option ? (
                <ReturnCell trade={t} />
              ) : (
                <>
                  <Signed value={t.returnPct}>{formatPct(t.returnPct, true)}</Signed>
                  <span className="text-xs text-ink-muted">
                    {' '}
                    of {formatMoney(t.capital)} put to work
                  </span>
                </>
              )}
            </Item>
            <Item term="How it ended">
              {t.closedAt === null ? (
                <span className="text-ink-muted">Still open</span>
              ) : (
                <>
                  <div>{reasonText(t)}</div>
                  {t.ending?.detail && (
                    <div className="text-xs text-ink-muted">{t.ending.detail}</div>
                  )}
                </>
              )}
            </Item>
          </dl>

          {t.option && (
            <OptionStorySection
              story={t.option}
              closed={t.closedAt !== null}
              underlyingNow={openNow(t)?.ladder?.underlying ?? null}
              when={when}
            />
          )}
          {t.campaigns && t.campaigns.campaigns.length > 0 && (
            <CampaignsSection campaigns={t.campaigns} when={when} />
          )}

          {t.cycleId && <ExitChecksSection cycleId={t.cycleId} when={when} />}

          <div className="space-y-2">
            <h3 className="text-sm font-semibold">Orders</h3>
            {error && <Alert>{error}</Alert>}
            {!orders && !error && <p className="text-sm">Loading orders…</p>}
            {orders && orders.length === 0 && (
              <p className="text-sm text-ink-muted">No orders are stored for this cycle.</p>
            )}
            {orders && orders.length > 0 && (
              <Table label={`Cycle ${t.seq} orders`} phoneStack sortable={false}>
                <thead>
                  <tr>
                    <Th>Phase</Th>
                    <Th>Order</Th>
                    <Th>Side</Th>
                    <Th numeric>Filled / qty</Th>
                    <Th numeric>Average fill</Th>
                    <Th>Status</Th>
                    <Th>Filled</Th>
                  </tr>
                </thead>
                <tbody>
                  {[...orders]
                    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
                    .map((o) => {
                      const s = ORDER_STATE[o.state];
                      return (
                        <tr key={o.id}>
                          <Td>{PHASE_LABELS[o.phase]}</Td>
                          <Td>
                            <div className="font-medium">{o.legLabel}</div>
                            <div className="text-xs text-ink-muted">
                              <Ticker symbol={o.symbol} />
                            </div>
                          </Td>
                          <Td>{SIDE_LABELS[o.side as keyof typeof SIDE_LABELS] ?? o.side}</Td>
                          <Td numeric>
                            {o.filledQuantity} / {o.quantity}
                          </Td>
                          <Td numeric>{o.averagePrice ? formatPrice(o.averagePrice) : '—'}</Td>
                          <Td>
                            <Badge tone={s.tone}>{s.label}</Badge>
                            {o.reason && (
                              <span className="mt-0.5 block max-w-[18rem] text-xs text-ink-muted">
                                {o.reason}
                              </span>
                            )}
                          </Td>
                          <Td className="whitespace-nowrap">
                            {o.filledAt ? when(o.filledAt) : '—'}
                          </Td>
                        </tr>
                      );
                    })}
                </tbody>
              </Table>
            )}
            <p className="text-sm">
              <Link
                className="underline"
                href={`/execution/orders?runtime=${t.runtimeId}&cycle=${t.cycleId}`}
              >
                Open these orders in Execution
              </Link>
            </p>
          </div>
        </div>
      )}
      <div className="mt-4 flex justify-end">
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      </div>
    </Dialog>
  );
}

/**
 * Details' CURRENT VALUE and OPEN P/L (N675, brief §2D): the same figures the
 * list derives NOW from, one source per cycle, with its time and basis.
 */
function OpenNowItems({
  trade: t,
  when,
}: {
  trade: PerformanceTradeDto;
  when: (iso: string | null) => string;
}) {
  const now = openNow(t);
  if (!now) return null;
  const basis =
    now.source === 'exit_check'
      ? `at the touch, from the exit check of ${when(now.at)}`
      : `at Positions prices of ${when(now.at)}${now.stale ? ' (stale)' : ''}`;
  return (
    <>
      <Item term="Current value">
        {now.value === null ? (
          <span className="text-ink-muted" title={now.note ?? undefined}>
            —{now.note ? ` (${now.note})` : ''}
          </span>
        ) : (
          <>
            <Signed value={now.value}>{formatSignedMoney(now.value)}</Signed>
            <span className="text-xs text-ink-muted"> to close now, {basis}</span>
          </>
        )}
      </Item>
      <Item term="Open P/L">
        {now.openPnl === null ? (
          <span className="text-ink-muted">—</span>
        ) : (
          <>
            <Signed value={now.openPnl}>{formatSignedMoney(now.openPnl)}</Signed>
            <span className="text-xs text-ink-muted"> unrealized, after opening fees</span>
          </>
        )}
      </Item>
    </>
  );
}

/** A process cycle's campaigns (brief v0.2 §4.4), as the strategy page's Sales section splits them. */
function CampaignsSection({
  campaigns: { campaigns, unsegmented },
  when,
}: {
  campaigns: NonNullable<PerformanceTradeDto['campaigns']>;
  when: (iso: string | null) => string;
}) {
  const several = campaigns.some((c) => c.unit > 1);
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold">Campaigns</h3>
      <Table label="Campaigns" phoneStack sortable={false}>
        <thead>
          <tr>
            <Th>Campaign</Th>
            <Th>Started</Th>
            <Th>Ended</Th>
            <Th numeric>Sales</Th>
            <Th numeric>Total</Th>
          </tr>
        </thead>
        <tbody>
          {campaigns.map((c) => (
            <tr key={`${c.unit}-${c.seq}`}>
              <Td>{several ? `Unit ${c.unit} · ${c.seq}` : c.seq}</Td>
              <Td className="whitespace-nowrap">{when(c.openedAt)}</Td>
              <Td>
                {c.closedAt ? (
                  <>
                    <span className="whitespace-nowrap">{when(c.closedAt)}</span>
                    {c.endedBy && (
                      <span className="block text-xs text-ink-muted">
                        {CAMPAIGN_END[c.endedBy]}
                      </span>
                    )}
                  </>
                ) : (
                  <Badge tone="info">Running</Badge>
                )}
              </Td>
              <Td numeric>{c.saleIds.length}</Td>
              <Td numeric>
                <Signed value={c.total}>{formatSignedMoney(c.total)}</Signed>
              </Td>
            </tr>
          ))}
          {unsegmented && (
            <tr>
              <Td>Unit not recorded</Td>
              <Td>—</Td>
              <Td>—</Td>
              <Td numeric>{unsegmented.saleIds.length}</Td>
              <Td numeric>
                <Signed value={unsegmented.total}>{formatSignedMoney(unsegmented.total)}</Signed>
              </Td>
            </tr>
          )}
        </tbody>
      </Table>
      <p className="text-xs text-ink-muted">
        Campaign totals are option credits kept less buy-backs, plus the share leg, bought contracts
        and share trades. The strategy page's Sales section lists each sale.
      </p>
    </div>
  );
}

const NOT_RECORDED = <span className="text-ink-muted">Not recorded</span>;

/** The options trade story (brief v0.2 §§4.1, 4.3): what was traded and what it was worth when. */
function OptionStorySection({
  story: o,
  closed,
  underlyingNow,
  when,
}: {
  story: NonNullable<PerformanceTradeDto['option']>;
  closed: boolean;
  /** N675: the underlying's price now, for an open cycle. */
  underlyingNow: UnderlyingNow | null;
  when: (iso: string | null) => string;
}) {
  const at = (p: { price: string; at: string } | null) =>
    p ? `${formatMoney(p.price)} at order time` : null;
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold">Options</h3>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        <Item term="Structure">
          {o.underlying ? `${o.underlying} ${o.structure}` : o.structure}
        </Item>
        <Item term="DTE at entry">
          {o.dteAtEntry === null ? NOT_RECORDED : `${o.dteAtEntry} calendar days`}
        </Item>
        <Item term={o.kind === 'credit' ? 'Credit at entry' : 'Debit at entry'}>
          {formatMoney(Math.abs(Number(o.entryNet)))}
          <span className="text-xs text-ink-muted"> from the fills</span>
        </Item>
        <Item term="Exit cash flow">
          {o.exitNet === null ? (
            <span className="text-ink-muted">Nothing closed yet</span>
          ) : (
            <Signed value={o.exitNet}>{formatSignedMoney(o.exitNet)}</Signed>
          )}
        </Item>
        <Item term="Max loss">
          {o.maxLoss === null ? (
            NOT_RECORDED
          ) : (
            <>
              {formatMoney(o.maxLoss)}
              <span className="text-xs text-ink-muted">
                {' '}
                {o.maxLossBasis === 'debit_paid' ? 'the debit paid' : 'at order time'}
              </span>
            </>
          )}
        </Item>
        {o.cashSetAside !== null && (
          <Item term="Cash set aside">{formatMoney(o.cashSetAside)}</Item>
        )}
        <Item term="Underlying at entry">{at(o.underlyingAtEntry) ?? NOT_RECORDED}</Item>
        {closed ? (
          <Item term="Underlying at exit">{at(o.underlyingAtExit) ?? NOT_RECORDED}</Item>
        ) : (
          <Item term="Underlying now">
            {underlyingNow?.price != null ? (
              <>
                {formatMoney(underlyingNow.price)}
                <span className="text-xs text-ink-muted">
                  {' '}
                  {underlyingNow.basis === 'close' ? 'official close' : 'last trade'},{' '}
                  {when(underlyingNow.at)}
                </span>
              </>
            ) : (
              <span className="text-ink-muted">No current price</span>
            )}
          </Item>
        )}
        {o.underlyingMovePct !== null && (
          <Item term="Underlying move">
            <Signed value={o.underlyingMovePct}>{formatPct(o.underlyingMovePct, true)}</Signed>
          </Item>
        )}
        <Item term="IV percentile at entry">
          {o.ivPercentileAtEntry ? (
            <>
              {formatPct(Number(o.ivPercentileAtEntry.value).toFixed(0))}
              <span className="text-xs text-ink-muted">
                {' '}
                at order time (signal of {formatDay(o.ivPercentileAtEntry.asOf)})
              </span>
            </>
          ) : (
            NOT_RECORDED
          )}
        </Item>
      </dl>
    </div>
  );
}

const EXIT_CHECKS_SHOWN = 10;

/**
 * The cycle's Exit when checks, newest first (N657): each close the rule was
 * read at, what each reading was and whether the Exit was placed. Display
 * only; the checks are the ones the worker already stores.
 */
function ExitChecksSection({
  cycleId,
  when,
}: {
  cycleId: string;
  when: (iso: string | null) => string;
}) {
  const [data, setData] = useState<CycleExitChecksDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);

  useEffect(() => {
    let live = true;
    setData(null);
    setError(null);
    setAll(false);
    apiClient.execution.cycleExitChecks(cycleId).then(
      (r) => live && setData(r),
      () =>
        live && setError("This cycle's exit checks could not be loaded. Try again in a moment."),
    );
    return () => {
      live = false;
    };
  }, [cycleId]);

  return (
    <ExitChecksView
      data={data}
      error={error}
      all={all}
      onShowAll={() => setAll(true)}
      when={when}
    />
  );
}

/** The Exit checks list for loaded checks (or the loading / error line). */
export function ExitChecksView({
  data,
  error,
  all,
  onShowAll,
  when,
}: {
  data: CycleExitChecksDto | null;
  error: string | null;
  all: boolean;
  onShowAll: () => void;
  when: (iso: string | null) => string;
}) {
  // "this instrument" in a group pick's cycle reads as the pick's symbol.
  const condition = useMemo((): ConditionNode | null => {
    if (!data?.condition) return null;
    const ctx = data.contextInstrumentId;
    if (!ctx) return data.condition as ConditionNode;
    return JSON.parse(
      JSON.stringify(data.condition).replaceAll(CONTEXT_INSTRUMENT_ID, ctx),
    ) as ConditionNode;
  }, [data]);

  if (data && !condition && data.checks.length === 0) return null;
  const symbol = (id: string) => data?.symbols[id];
  const shown = data ? (all ? data.checks : data.checks.slice(0, EXIT_CHECKS_SHOWN)) : [];
  // N668: an options block's checks store their readings as lines, read in the session.
  const options = !condition && (data?.checks ?? []).some((c) => c.values.kind === 'option_exit');

  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold">Exit checks</h3>
      <p className="text-sm text-ink-muted">
        {options
          ? 'The options exits are checked through the session on current quotes; the profit target reads the cost to close at the touch. A check is listed when it fires, when its result changes, or every 15 minutes.'
          : 'Exit when is checked each time a new close is in. A check that holds places the Exit, which fills at the next open.'}
      </p>
      {error && <Alert>{error}</Alert>}
      {!data && !error && <p className="text-sm">Loading exit checks…</p>}
      {data && data.checks.length === 0 && (
        <p className="text-sm text-ink-muted">No exit checks are stored for this cycle yet.</p>
      )}
      {data && data.checks.length > 0 && (
        <Table label="Exit checks" phoneStack sortable={false}>
          <thead>
            <tr>
              <Th>{options ? 'Checked at' : 'Close'}</Th>
              <Th>Readings</Th>
              <Th>Result</Th>
              <Th>Checked</Th>
            </tr>
          </thead>
          <tbody>
            {shown.map((c) => {
              const lines = condition ? conditionCheckLines(condition, c.values, symbol) : [];
              const optionLines = optionCheckLines(c.values);
              return (
                <tr key={c.id}>
                  <Td className="whitespace-nowrap">
                    {optionLines.length > 0
                      ? when(c.dataTime)
                      : formatDay(nyDate(new Date(c.dataTime)))}
                  </Td>
                  <Td>
                    {lines.length === 0 && optionLines.length === 0 && (
                      <span className="text-ink-muted">—</span>
                    )}
                    {optionLines.map((l, i) => (
                      <div key={`o${i}`} className="text-sm">
                        {l}
                      </div>
                    ))}
                    {lines.map((l, i) => (
                      <div key={i} className="text-sm">
                        {l.text}
                        <span className="text-ink-muted">
                          {' · read '}
                          {l.value ?? 'missing'}
                          {l.met === true ? ' · yes' : l.met === false ? ' · no' : ''}
                        </span>
                      </div>
                    ))}
                  </Td>
                  <Td>
                    <ExitCheckResult result={c.result} fired={c.fired} />
                  </Td>
                  <Td className="whitespace-nowrap">{when(c.evaluatedAt)}</Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
      {data && !all && data.checks.length > EXIT_CHECKS_SHOWN && (
        <Button variant="secondary" onClick={onShowAll}>
          Show all {data.checks.length} checks
        </Button>
      )}
      {data?.more && (all || data.checks.length <= EXIT_CHECKS_SHOWN) && (
        <p className="text-xs text-ink-muted">
          Only the newest {data.checks.length} checks are listed.
        </p>
      )}
    </div>
  );
}

/** N668: an options exit check's stored lines, in order. */
function optionCheckLines(values: Record<string, string | null>): string[] {
  if (values.kind !== 'option_exit') return [];
  return Object.keys(values)
    .filter((k) => k.startsWith('line:'))
    .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
    .flatMap((k) => (values[k] ? [values[k] as string] : []));
}

function ExitCheckResult({ result, fired }: { result: string; fired: boolean }) {
  if (fired) return <Badge tone="ok">Exit placed</Badge>;
  if (result === 'true') return <Badge tone="warn">Held, not placed</Badge>;
  if (result === 'unknown') return <Badge tone="warn">Unknown: data missing or stale</Badge>;
  return <Badge tone="neutral">Not due</Badge>;
}

function Item({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-semibold uppercase tracking-wide text-ink-muted">{term}</dt>
      <dd className="text-content">{children}</dd>
    </div>
  );
}

/** The cycle's symbols as in assetText ("A / B"), each one a ticker that opens its pop-up. */
function AssetTickers({ trade }: { trade: Pick<PerformanceTradeDto, 'legs'> }) {
  const symbols = [...new Set(trade.legs.map((l) => l.symbol))];
  if (symbols.length === 0) return <>—</>;
  return (
    <>
      {symbols.map((s, i) => (
        <span key={s}>
          {i > 0 && ' / '}
          <Ticker symbol={s} />
        </span>
      ))}
    </>
  );
}
