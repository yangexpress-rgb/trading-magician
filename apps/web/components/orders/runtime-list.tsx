'use client';

import { STRATEGY_CATEGORY_LABELS, type StrategyCategory } from '@tm/domain';
import type { RunDetailKindDto, RuntimeSummaryDto } from '@tm/contracts';
import { Badge, Button, cx } from '@tm/ui';
import Link from 'next/link';
import { accountButtonText, accountText } from '@/components/accounts/account-label';
import { Fragment, useMemo, type ReactNode } from 'react';
import { DataTable } from '@/components/list/data-table';
import { useListLayout } from '@/components/list/list-layouts';
import { PAGE_SIZE, Pager } from '@/components/list/pager';
import { StrategyTypeTag } from '@/components/strategy/strategy-type';
import { formatMoney, formatPct, formatSignedMoney } from '@/lib/backtest-text';
import { dayIn, type ColumnFilters, type ListColumn } from '@/lib/list-table';
import { RUNTIME_STATUS, runtimeShownStatus } from '@/lib/order-text';
import {
  countQuickFilters,
  emptyRuntimeFilters,
  matchesRuntime,
  winRate,
  type RuntimeListFilters,
} from '@/lib/runtime-list';
import { signTone } from '@/lib/sign-tone';
import { strategyExecutionPath } from '@/lib/execution-tabs';
import type { RunDetailRequest } from './run-detail';
import { SeeStates } from './cycle-counts';

/**
 * The track-record columns (N677) count every run the strategy has had, stopped
 * ones included, as its execution page's Results card does; the today columns,
 * Active, Entering and the money columns are this run's.
 */
const ALL_RUNS_TITLE = (what: string) =>
  `${what}, over every run of this strategy (stopped runs included), as its execution page counts them. Click a figure to list them.`;

/** What keeps its own click inside a row: the drill-in ignores double-clicks on these. */
const INTERACTIVE = 'a, button, input, select, textarea, [role="button"]';

/** The list layouts and column filters belong to this list id (N590, N593). */
export const STRATEGIES_LIST = 'execution.strategies';

/** A list shown a page at a time on the client: the page and how to move to another. */
export interface RunPaging {
  page: number;
  onPage: (page: number) => void;
}

const num = (s: string) => Number(s);
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * The Strategies registry (list layouts brief v0.2 §7 pilot, N593): every
 * column with its id, sort value and filter, so the list sorts and filters
 * all its runs before the page, and layouts can hide, move and size them.
 */
export function runtimeColumns({
  when,
  sessionText,
  highlight,
  onOrders,
  onPositions,
  onDetail,
}: {
  when: (iso: string) => string;
  sessionText: string;
  highlight: string | undefined;
  onOrders: (runtime: RuntimeSummaryDto) => void;
  onPositions: (runtime: RuntimeSummaryDto) => void;
  onDetail: (request: RunDetailRequest) => void;
}): ListColumn<RuntimeSummaryDto>[] {
  const zone = localZone();
  const detail = (r: RuntimeSummaryDto, kind: RunDetailKindDto, column: string) => () =>
    onDetail({ runtime: r, kind, column });
  const count = (
    id: string,
    label: string,
    value: (r: RuntimeSummaryDto) => number,
    tone: string,
    kind: RunDetailKindDto,
    header?: ReactNode,
  ): ListColumn<RuntimeSummaryDto> => ({
    id,
    label,
    ...(header ? { header } : {}),
    numeric: true,
    cellClassName: 'font-semibold tabular-nums',
    cell: (r) => (
      <span className={value(r) > 0 ? tone : 'text-ink-muted'}>
        <Figure
          label={id === 'completedToday' ? `${value(r)} completed today` : String(value(r))}
          onOpen={detail(r, kind, label)}
        >
          {value(r)}
        </Figure>
      </span>
    ),
    sortValue: value,
    filter: { kind: 'number', value },
  });
  const money = (
    id: string,
    label: string,
    value: (r: RuntimeSummaryDto) => string,
    title: string | null,
  ): ListColumn<RuntimeSummaryDto> => ({
    id,
    label,
    ...(title ? { header: <span title={title}>{label}</span> } : {}),
    numeric: true,
    cellClassName: 'tabular-nums',
    cell: (r) => formatMoney(value(r)),
    sortValue: (r) => num(value(r)),
    filter: { kind: 'number', value: (r) => num(value(r)) },
  });
  return [
    {
      id: 'number',
      label: 'Number',
      cellClassName: 'font-mono text-xs whitespace-nowrap',
      // The number opens the strategy's execution page (N615); its name opens Strategy Lab.
      cell: (r) =>
        r.strategyNumber && r.strategyId ? (
          <Link
            href={strategyExecutionPath(r.strategyId)}
            title={`${r.strategyNumber}: positions, cycles and results`}
            className="underline"
          >
            {r.strategyNumber}
          </Link>
        ) : (
          (r.strategyNumber ?? '—')
        ),
      sortValue: (r) => r.strategyNumber ?? '',
      filter: { kind: 'values', value: (r) => r.strategyNumber },
    },
    {
      id: 'strategy',
      label: 'Strategy',
      cellClassName: 'min-w-[10rem]',
      // Name at most two lines, then "..." (N496); the full text in the tooltip.
      cell: (r) =>
        r.strategyId ? (
          <Link
            href={`/strategy-lab/${r.strategyId}`}
            title={r.strategyName}
            className="line-clamp-2 font-semibold underline"
          >
            {r.strategyName}
          </Link>
        ) : (
          <span title={r.strategyName} className="line-clamp-2 font-semibold">
            {r.strategyName}
          </span>
        ),
      sortValue: (r) => r.strategyName,
      filter: { kind: 'values', value: (r) => r.strategyName },
    },
    {
      // The type of the version it trades (N413), in a column of its own (N415).
      id: 'type',
      label: 'Type',
      cellClassName: 'whitespace-nowrap',
      cell: (r) => <StrategyTypeTag category={r.category} />,
      sortValue: (r) => r.category,
      filter: {
        kind: 'values',
        value: (r) => r.category,
        label: (v) => STRATEGY_CATEGORY_LABELS[v as StrategyCategory] ?? v,
      },
    },
    {
      id: 'account',
      label: 'Account',
      cellClassName: 'text-xs',
      cell: (r) => (
        <span title={accountText(r.accountName, r.accountMode)} className="line-clamp-2">
          {/* Words kept whole so the masked number is never cut off (N496). */}
          {accountButtonText(r.accountName, r.accountMode)
            .split(' ')
            .map((w, i) => (
              <Fragment key={i}>
                {i > 0 && ' '}
                <span className="whitespace-nowrap">{w}</span>
              </Fragment>
            ))}
        </span>
      ),
      sortValue: (r) => r.accountName,
      filter: { kind: 'values', value: (r) => accountButtonText(r.accountName, r.accountMode) },
    },
    {
      id: 'status',
      label: 'Status',
      cell: (r) => {
        const s = RUNTIME_STATUS[runtimeShownStatus(r)];
        const isNew = highlight === r.strategyId && r.status !== 'stopped';
        return (
          <>
            <span className="flex flex-wrap items-center gap-1">
              <Badge tone={s.tone}>{s.label}</Badge>
              {isNew && <Badge tone="info">Just started</Badge>}
            </span>
            {r.status === 'paused' && r.pauseReason && (
              <span
                className="mt-0.5 block max-w-[7rem] truncate text-xs text-ink-muted"
                title={r.pauseReason}
              >
                {r.pauseReason}
              </span>
            )}
            {r.status !== 'stopped' && r.fallbackFeed && (
              <span className="mt-0.5 block text-xs text-warn">
                Now pricing from the fallback feed {r.fallbackFeed}
              </span>
            )}
          </>
        );
      },
      sortValue: (r) => RUNTIME_STATUS[runtimeShownStatus(r)].label,
      filter: { kind: 'values', value: (r) => RUNTIME_STATUS[runtimeShownStatus(r)].label },
    },
    {
      id: 'started',
      label: 'Started',
      cell: (r) => <When iso={r.startedAt} text={when(r.startedAt)} />,
      sortValue: (r) => Date.parse(r.startedAt),
      filter: { kind: 'date', value: (r) => dayIn(r.startedAt, zone) },
    },
    {
      id: 'lastEntry',
      label: 'Last entry',
      cell: (r) =>
        r.lastEntryAt ? (
          <When iso={r.lastEntryAt} text={when(r.lastEntryAt)} />
        ) : (
          <span className="text-ink-muted">None yet</span>
        ),
      sortValue: (r) => (r.lastEntryAt ? Date.parse(r.lastEntryAt) : null),
      filter: {
        kind: 'date',
        value: (r) => (r.lastEntryAt ? dayIn(r.lastEntryAt, zone) : null),
        blankLabel: 'No entry yet',
      },
    },
    count(
      'completedToday',
      'Completed today',
      (r) => r.completedToday,
      'text-ok',
      'completed_today',
      <span
        title={`Cycles that completed in the ${sessionText} session. Click a figure to list them with their orders.`}
      >
        Completed today
      </span>,
    ),
    count('active', 'Active', (r) => r.cycles.active, 'text-info', 'active'),
    count(
      'rejectedToday',
      'Rejected today',
      (r) => r.rejectedToday,
      'text-danger',
      'rejected_today',
      <span
        title={`Cycles that ended with nothing filled in the ${sessionText} session. Click a figure to list them with their orders.`}
      >
        Rejected today
      </span>,
    ),
    {
      id: 'todayPnl',
      label: "Today's return",
      header: (
        <span
          title={`Realized plus unrealized P/L over the ${sessionText} session, in dollars and as a % of the capital at work that session.`}
        >
          Today&apos;s return
        </span>
      ),
      numeric: true,
      cellClassName: 'tabular-nums',
      cell: (r) => <TodayReturn today={r.today} open={detail(r, 'today', "Today's return")} />,
      sortValue: (r) => num(r.today.pnl),
      filter: { kind: 'number', value: (r) => num(r.today.pnl), pnl: true },
    },
    {
      id: 'completed',
      label: 'Completed',
      header: <span title={ALL_RUNS_TITLE('Cycles whose lots have all closed')}>Completed</span>,
      numeric: true,
      cellClassName: 'font-semibold tabular-nums',
      // State machines count by states, not cycles (N572).
      cell: (r) =>
        r.machine ? (
          <SeeStates strategyId={r.strategyId} short execution />
        ) : (
          <span className={r.allRuns.completed > 0 ? 'text-ok' : 'text-ink-muted'}>
            <Figure
              label={String(r.allRuns.completed)}
              onOpen={detail(r, 'all_completed', 'Completed')}
            >
              {r.allRuns.completed}
            </Figure>
          </span>
        ),
      sortValue: (r) => (r.machine ? null : r.allRuns.completed),
      filter: { kind: 'number', value: (r) => (r.machine ? null : r.allRuns.completed) },
    },
    count(
      'rejected',
      'Rejected',
      (r) => r.allRuns.rejected,
      'text-danger',
      'all_rejected',
      <span title={ALL_RUNS_TITLE('Cycles that ended with nothing filled')}>Rejected</span>,
    ),
    count('entering', 'Entering', (r) => r.cycles.entering, 'text-warn', 'entering'),
    money(
      'initialCapital',
      'Initial capital',
      (r) => r.startingCapital,
      'The money this run started with.',
    ),
    money(
      'holdings',
      'Holdings',
      (r) => r.holdingsValue,
      "What the run's holdings are worth now, at the last price (cost where no price).",
    ),
    money('cash', 'Cash', (r) => r.cash, null),
    money('equity', 'Current equity', (r) => r.equity, 'Holdings plus cash.'),
    {
      id: 'gainPct',
      label: 'Gain % (this run)',
      header: (
        <span title="This run's current equity against this run's initial capital. A restarted strategy starts again at 0%; earlier runs' results are in Realized P/L (all runs).">
          Gain % (this run)
        </span>
      ),
      numeric: true,
      cellClassName: 'tabular-nums',
      cell: (r) =>
        r.gainPct === null ? (
          <span className="text-ink-muted">—</span>
        ) : (
          <span className={signTone(r.gainPct)}>{formatPct(r.gainPct, true)}</span>
        ),
      sortValue: (r) => (r.gainPct === null ? null : num(r.gainPct)),
      filter: {
        kind: 'number',
        value: (r) => (r.gainPct === null ? null : num(r.gainPct)),
        pnl: true,
      },
    },
    {
      id: 'realizedPnl',
      label: 'Realized P/L (all runs)',
      header: (
        <span title={ALL_RUNS_TITLE('Net P/L of the completed cycles, after fees')}>
          Realized P/L (all runs)
        </span>
      ),
      numeric: true,
      cellClassName: 'tabular-nums',
      cell: (r) => (
        <Figure
          label={`Realized P/L (all runs) ${formatSignedMoney(r.allRuns.realizedPnl)}`}
          onOpen={detail(r, 'all_completed', 'Realized P/L (all runs)')}
        >
          <span className={signTone(r.allRuns.realizedPnl)}>
            {formatSignedMoney(r.allRuns.realizedPnl)}
          </span>
        </Figure>
      ),
      sortValue: (r) => num(r.allRuns.realizedPnl),
      filter: { kind: 'number', value: (r) => num(r.allRuns.realizedPnl), pnl: true },
    },
    {
      id: 'winRate',
      label: 'Win rate',
      header: (
        <span title={ALL_RUNS_TITLE('Share of the completed cycles that closed with a gain')}>
          Win rate
        </span>
      ),
      numeric: true,
      cellClassName: 'tabular-nums',
      cell: (r) => {
        const rate = winRate(r);
        return r.machine ? (
          <SeeStates strategyId={r.strategyId} short execution />
        ) : rate === null ? (
          <span className="text-ink-muted">—</span>
        ) : (
          <Figure
            label={`Win rate ${rate.toFixed(0)}%`}
            onOpen={detail(r, 'all_completed', 'Win rate')}
          >
            {formatPct(rate.toFixed(0))}
          </Figure>
        );
      },
      sortValue: (r) => (r.machine ? null : winRate(r)),
      filter: { kind: 'number', value: (r) => (r.machine ? null : winRate(r)) },
    },
    {
      id: 'actions',
      label: 'Actions',
      header: <span className="sr-only">Actions</span>,
      cellClassName: 'whitespace-nowrap',
      cell: (r) => (
        // Shown on hover with a mouse, always on touch screens (brief §3.3).
        <span className="flex gap-1 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:hover)]:opacity-0">
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Show the orders of ${r.strategyNumber ? `${r.strategyNumber} ` : ''}${r.strategyName}`}
            onClick={() => onOrders(r)}
          >
            Orders
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Show the positions of ${r.strategyNumber ? `${r.strategyNumber} ` : ''}${r.strategyName}`}
            onClick={() => onPositions(r)}
          >
            Positions
          </Button>
        </span>
      ),
    },
  ];
}

/**
 * Strategies in execution as a list (N304, renamed N415; on the column table
 * since N593): one row per run with its key figures. Every header sorts (two
 * levels with Shift+click) and filters by double-click or its funnel, over
 * every run, before the page; the column filters live in the page address,
 * and the list has saved layouts.
 */
export function RuntimeList({
  runtimes,
  highlight,
  when,
  onOrders,
  onPositions,
  onDetail,
  filters,
  onFilters,
  columnFilters,
  onColumnFilters,
  todaySession,
  paging,
}: {
  runtimes: RuntimeSummaryDto[];
  highlight: string | undefined;
  when: (iso: string) => string;
  /** The row was double-clicked (or Enter on it), or its Orders button: this run's orders. */
  onOrders: (runtime: RuntimeSummaryDto) => void;
  /** Its Positions button: this strategy's positions. */
  onPositions: (runtime: RuntimeSummaryDto) => void;
  /** A figure was clicked: list the orders it counts (N305, single click since brief v0.3). */
  onDetail: (request: RunDetailRequest) => void;
  /** The quick filters beside List and Cards, and the status in the filter bar. */
  filters: RuntimeListFilters;
  onFilters: (f: RuntimeListFilters) => void;
  /** The header filters, kept in the page address (brief v0.2 §1). */
  columnFilters: ColumnFilters;
  onColumnFilters: (filters: ColumnFilters) => void;
  /** The NYSE session "today" means (N326), as a New York date. */
  todaySession: string;
  /**
   * Shown a page at a time (the Stopped list): every run is in the table,
   * which sorts them all and then shows this page.
   */
  paging?: RunPaging | undefined;
}) {
  const sessionText = sessionLabel(todaySession);
  const columns = useMemo(
    () => runtimeColumns({ when, sessionText, highlight, onOrders, onPositions, onDetail }),
    [when, sessionText, highlight, onOrders, onPositions, onDetail],
  );
  // The quick filters and status narrow the runs first; the header filters work on the rest.
  const runs = useMemo(
    () => runtimes.filter((r) => matchesRuntime(r, filters, Date.now(), todaySession)),
    [runtimes, filters, todaySession],
  );
  const quick = countQuickFilters(filters) + (filters.status ? 1 : 0);
  const { ready, layout, onWidth, sort, onSort, toolbar } = useListLayout(
    STRATEGIES_LIST,
    columns,
    { filters: columnFilters, onFilters: onColumnFilters },
  );

  return (
    <div className="space-y-2">
      {quick > 0 && (
        <p className="flex flex-wrap items-center gap-2 text-sm text-ink-muted" role="status">
          Showing {runs.length} of {runtimes.length}.
          <Button size="sm" variant="ghost" onClick={() => onFilters(emptyRuntimeFilters())}>
            Clear filters ({quick})
          </Button>
        </p>
      )}
      {!ready ? (
        <p className="text-sm text-ink-muted">Loading layout…</p>
      ) : (
        <DataTable
          label="Strategies in execution"
          columns={columns}
          rows={runs}
          rowKey={(r) => r.id}
          page={paging?.page}
          pageSize={paging ? PAGE_SIZE : undefined}
          footer={
            paging
              ? (total) => (
                  <Pager
                    page={paging.page}
                    total={total}
                    noun="stopped runs"
                    onPage={paging.onPage}
                  />
                )
              : undefined
          }
          filters={columnFilters}
          onFilters={onColumnFilters}
          columnTools
          rememberAs={STRATEGIES_LIST}
          layout={layout}
          onWidth={onWidth}
          sort={sort}
          onSort={onSort}
          toolbar={toolbar}
          empty="No strategy in execution matches these filters."
          rowProps={(r) => ({
            tabIndex: 0,
            title: "Double-click to see this run's orders",
            className: cx(
              'group cursor-pointer',
              highlight === r.strategyId && r.status !== 'stopped' && 'bg-info-soft',
            ),
            // Double-click on the row itself drills in (brief §3.3); a figure, button or
            // link inside keeps its own action.
            onDoubleClick: (e) => {
              if ((e.target as HTMLElement).closest(INTERACTIVE)) return;
              window.getSelection()?.removeAllRanges();
              onOrders(r);
            },
            onKeyDown: (e) => {
              if (e.key === 'Enter' && e.target === e.currentTarget) onOrders(r);
            },
          })}
        />
      )}
    </div>
  );
}

/**
 * A date and time that may break between the two, never inside either, so a
 * narrow window shows "Nov 19," over "8:37 AM" instead of scrolling sideways.
 */
function When({ iso, text }: { iso: string; text: string }) {
  const m = /^(.*?,)\s(.*)$/.exec(text);
  return (
    <time dateTime={iso}>
      {m ? (
        <>
          <span className="whitespace-nowrap">{m[1]}</span>{' '}
          <span className="whitespace-nowrap">{m[2]}</span>
        </>
      ) : (
        text
      )}
    </time>
  );
}

/**
 * A figure that lists what it counts on a single click (brief v0.3 §3.3, all figures
 * alike), or with Enter when it has focus. A double-click stays with the figure: it
 * never also drills into the row.
 */
function Figure({
  children,
  label,
  onOpen,
}: {
  children: ReactNode;
  label: string;
  onOpen: () => void;
}) {
  return (
    <span
      role="button"
      tabIndex={0}
      aria-label={`${label}: list the orders`}
      title="Click to list these cycles and their orders"
      onClick={onOpen}
      onDoubleClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        window.getSelection()?.removeAllRanges();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          onOpen();
        }
      }}
      className="cursor-pointer rounded px-0.5 select-none hover:bg-surface-2 hover:underline hover:decoration-dotted"
    >
      {children}
    </span>
  );
}

/** "Nov 21" for a New York session date, the session Today figures measure. */
function sessionLabel(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(d.getTime())
    ? date
    : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/**
 * Today's return (N327): realized plus unrealized over today's session, in
 * dollars over its %; hovering shows the two parts. A click lists the
 * cycles behind it.
 */
function TodayReturn({ today, open }: { today: RuntimeSummaryDto['today']; open: () => void }) {
  const parts = `Realized ${formatSignedMoney(today.realized)}, unrealized ${formatSignedMoney(today.unrealized)}`;
  return (
    <span title={parts}>
      <Figure label={`Today's return ${formatSignedMoney(today.pnl)}`} onOpen={open}>
        <span className={cx('font-semibold', signTone(today.pnl))}>
          {formatSignedMoney(today.pnl)}
        </span>
      </Figure>
      <span
        className={cx('block text-xs', today.pct === null ? 'text-ink-muted' : signTone(today.pct))}
      >
        {today.pct === null ? '—' : formatPct(today.pct, true)}
      </span>
    </span>
  );
}
