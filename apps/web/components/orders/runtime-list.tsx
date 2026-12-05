'use client';

import type { RunDetailKindDto, RuntimeSummaryDto } from '@tm/contracts';
import { Badge, Button, cx, Table, Td, Th } from '@tm/ui';
import Link from 'next/link';
import { accountButtonText, accountText } from '@/components/accounts/account-label';
import { Fragment, type ReactNode } from 'react';
import { HeaderFilter, type HeaderFilterDef } from '@/components/filters/header-filter';
import { PAGE_SIZE, Pager } from '@/components/list/pager';
import { StrategyTypeTag } from '@/components/strategy/strategy-type';
import { formatMoney, formatPct, formatSignedMoney } from '@/lib/backtest-text';
import { RUNTIME_STATUS, runtimeShownStatus } from '@/lib/order-text';
import {
  countRuntimeFilters,
  emptyRuntimeFilters,
  matchesRuntime,
  parseBound,
  PERIODS,
  winRate,
  type RangeKey,
  type RuntimeListFilters,
} from '@/lib/runtime-list';
import { signTone } from '@/lib/sign-tone';
import type { RunDetailRequest } from './run-detail';
import { SeeStates } from './cycle-counts';

const PERIOD_OPTIONS = [
  { value: '', label: 'Any time' },
  ...PERIODS.map((p) => ({ value: p.value, label: p.label })),
];

const badBound = (t: string) => parseBound(t) === null;

/** What keeps its own click inside a row: the drill-in ignores double-clicks on these. */
const INTERACTIVE = 'a, button, input, select, textarea, [role="button"]';

/** A list shown a page at a time on the client: the page and how to move to another. */
export interface RunPaging {
  page: number;
  onPage: (page: number) => void;
}

/**
 * Strategies in execution as a list (N304, renamed N415): one row per run with its key figures.
 * Every column header sorts the rows (N303) and has a funnel that filters them.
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
  filters: RuntimeListFilters;
  onFilters: (f: RuntimeListFilters) => void;
  /** The NYSE session "today" means (N326), as a New York date. */
  todaySession: string;
  /**
   * Shown a page at a time (the Stopped list): every run is in the table,
   * which sorts them all and then shows this page.
   */
  paging?: RunPaging | undefined;
}) {
  const sessionText = sessionLabel(todaySession);
  const shown = runtimes.filter((r) => matchesRuntime(r, filters, Date.now(), todaySession));
  const set = countRuntimeFilters(filters);
  const patch = (p: Partial<RuntimeListFilters>) => onFilters({ ...filters, ...p });
  const setRange = (key: RangeKey, end: 'min' | 'max', text: string) =>
    patch({ ranges: { ...filters.ranges, [key]: { ...filters.ranges[key], [end]: text } } });

  const range = (key: RangeKey, label: string, hint?: string) => {
    const def: HeaderFilterDef = {
      kind: 'range',
      key,
      label,
      min: filters.ranges[key].min,
      max: filters.ranges[key].max,
      invalid: badBound,
      ...(hint ? { hint } : {}),
    };
    return (
      <HeaderFilter
        filter={def}
        onRange={(end, text) => setRange(key, end, text)}
        onClear={() => patch({ ranges: { ...filters.ranges, [key]: { min: '', max: '' } } })}
      />
    );
  };

  return (
    <div>
      {set > 0 && (
        <p className="mb-2 flex flex-wrap items-center gap-2 text-sm text-ink-muted" role="status">
          Showing {shown.length} of {runtimes.length}.
          <Button size="sm" variant="ghost" onClick={() => onFilters(emptyRuntimeFilters())}>
            Clear filters ({set})
          </Button>
        </p>
      )}
      <Table
        label="Strategies in execution"
        page={paging?.page}
        pageSize={paging ? PAGE_SIZE : undefined}
      >
        <thead>
          <tr>
            <Th
              filter={
                <HeaderFilter
                  filter={{
                    kind: 'text',
                    key: 'number',
                    label: 'Number',
                    value: filters.number,
                    placeholder: 'S00041',
                  }}
                  onText={(number) => patch({ number })}
                  onClear={() => patch({ number: '' })}
                />
              }
            >
              Number
            </Th>
            <Th
              filter={
                <HeaderFilter
                  filter={{
                    kind: 'text',
                    key: 'strategy',
                    label: 'Strategy',
                    value: filters.strategy,
                    placeholder: 'VIX',
                  }}
                  onText={(strategy) => patch({ strategy })}
                  onClear={() => patch({ strategy: '' })}
                />
              }
            >
              Strategy
            </Th>
            {/* The type of the version it trades (N413), in a column of its own (N415). */}
            <Th>Type</Th>
            <Th>Account</Th>
            {/* Status is filtered in the Execution filter bar (brief v0.3 §3.2). */}
            <Th>Status</Th>
            <Th
              filter={
                <HeaderFilter
                  filter={{
                    kind: 'choice',
                    key: 'started',
                    label: 'Started',
                    value: filters.started,
                    options: PERIOD_OPTIONS,
                  }}
                  onChoice={(v) => patch({ started: v as RuntimeListFilters['started'] })}
                  onClear={() => patch({ started: '' })}
                />
              }
            >
              Started
            </Th>
            <Th
              filter={
                <HeaderFilter
                  filter={{
                    kind: 'choice',
                    key: 'lastEntry',
                    label: 'Last entry',
                    value: filters.lastEntry,
                    options: [...PERIOD_OPTIONS, { value: 'none', label: 'No entry yet' }],
                  }}
                  onChoice={(v) => patch({ lastEntry: v as RuntimeListFilters['lastEntry'] })}
                  onClear={() => patch({ lastEntry: '' })}
                />
              }
            >
              Last entry
            </Th>
            <Th numeric filter={range('completedToday', 'Completed today')}>
              <span
                title={`Cycles that completed in the ${sessionText} session. Click a figure to list them with their orders.`}
              >
                Completed today
              </span>
            </Th>
            <Th numeric filter={range('active', 'Active')}>
              Active
            </Th>
            <Th numeric filter={range('rejectedToday', 'Rejected today')}>
              <span
                title={`Cycles that ended with nothing filled in the ${sessionText} session. Click a figure to list them with their orders.`}
              >
                Rejected today
              </span>
            </Th>
            <Th
              numeric
              filter={range('todayPnl', "Today's return", 'In dollars, such as -50 or 200.')}
            >
              <span
                title={`Realized plus unrealized P/L over the ${sessionText} session, in dollars and as a % of the capital at work that session.`}
              >
                Today&apos;s return
              </span>
            </Th>
            <Th numeric filter={range('completed', 'Completed')}>
              Completed
            </Th>
            <Th numeric filter={range('rejected', 'Rejected')}>
              Rejected
            </Th>
            <Th numeric filter={range('entering', 'Entering')}>
              Entering
            </Th>
            <Th numeric>
              <span title="The money this run started with.">Initial capital</span>
            </Th>
            <Th numeric>
              <span title="What the run's holdings are worth now, at the last price (cost where no price).">
                Holdings
              </span>
            </Th>
            <Th numeric>Cash</Th>
            <Th numeric>
              <span title="Holdings plus cash.">Current equity</span>
            </Th>
            <Th numeric>
              <span title="Current equity against the initial capital.">Gain %</span>
            </Th>
            <Th numeric filter={range('pnl', 'Realized P/L', 'In dollars, such as -50 or 200.')}>
              Realized P/L
            </Th>
            <Th numeric filter={range('winRate', 'Win rate', 'In percent, such as 50.')}>
              Win rate
            </Th>
            <Th>
              <span className="sr-only">Actions</span>
            </Th>
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => {
            const s = RUNTIME_STATUS[runtimeShownStatus(r)];
            const isNew = highlight === r.strategyId && r.status !== 'stopped';
            const rate = winRate(r);
            const detail = (kind: RunDetailKindDto, column: string) => () =>
              onDetail({ runtime: r, kind, column });
            const href = r.strategyId ? `/strategy-lab/${r.strategyId}` : undefined;
            return (
              <tr
                key={r.id}
                tabIndex={0}
                title="Double-click to see this run's orders"
                className={cx('group cursor-pointer', isNew && 'bg-info-soft')}
                // Double-click on the row itself drills in (brief §3.3); a figure, button or
                // link inside keeps its own action.
                onDoubleClick={(e) => {
                  if ((e.target as HTMLElement).closest(INTERACTIVE)) return;
                  window.getSelection()?.removeAllRanges();
                  onOrders(r);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && e.target === e.currentTarget) onOrders(r);
                }}
              >
                <Td className="font-mono text-xs whitespace-nowrap">{r.strategyNumber ?? '—'}</Td>
                {/* Name and account at most two lines, then "..." (N496); the full text in the tooltip. */}
                <Td className="min-w-[10rem]">
                  {href ? (
                    <Link
                      href={href}
                      title={r.strategyName}
                      className="line-clamp-2 font-semibold underline"
                    >
                      {r.strategyName}
                    </Link>
                  ) : (
                    <span title={r.strategyName} className="line-clamp-2 font-semibold">
                      {r.strategyName}
                    </span>
                  )}
                </Td>
                <Td sortValue={r.category} className="whitespace-nowrap">
                  <StrategyTypeTag category={r.category} />
                </Td>
                <Td sortValue={r.accountName} className="text-xs">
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
                </Td>
                <Td sortValue={s.label}>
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
                </Td>
                <Td>
                  <When iso={r.startedAt} text={when(r.startedAt)} />
                </Td>
                <Td>
                  {r.lastEntryAt ? (
                    <When iso={r.lastEntryAt} text={when(r.lastEntryAt)} />
                  ) : (
                    <span className="text-ink-muted">None yet</span>
                  )}
                </Td>
                <Td
                  numeric
                  sortValue={r.completedToday}
                  className={cx(
                    'font-semibold tabular-nums',
                    r.completedToday > 0 ? 'text-ok' : 'text-ink-muted',
                  )}
                >
                  <Figure
                    label={`${r.completedToday} completed today`}
                    onOpen={detail('completed_today', 'Completed today')}
                  >
                    {r.completedToday}
                  </Figure>
                </Td>
                <Count n={r.cycles.active} tone="text-info" open={detail('active', 'Active')} />
                <Count
                  n={r.rejectedToday}
                  tone="text-danger"
                  open={detail('rejected_today', 'Rejected today')}
                />
                <TodayReturn today={r.today} open={detail('today', "Today's return")} />
                {r.machine ? (
                  <Td numeric sortValue="">
                    <SeeStates strategyId={r.strategyId} short />
                  </Td>
                ) : (
                  <Count
                    n={r.cycles.completed}
                    tone="text-ok"
                    open={detail('completed', 'Completed')}
                  />
                )}
                <Count
                  n={r.cycles.rejected}
                  tone="text-danger"
                  open={detail('rejected', 'Rejected')}
                />
                <Count
                  n={r.cycles.entering}
                  tone="text-warn"
                  open={detail('entering', 'Entering')}
                />
                <Td numeric sortValue={Number(r.startingCapital)} className="tabular-nums">
                  {formatMoney(r.startingCapital)}
                </Td>
                <Td numeric sortValue={Number(r.holdingsValue)} className="tabular-nums">
                  {formatMoney(r.holdingsValue)}
                </Td>
                <Td numeric sortValue={Number(r.cash)} className="tabular-nums">
                  {formatMoney(r.cash)}
                </Td>
                <Td numeric sortValue={Number(r.equity)} className="tabular-nums">
                  {formatMoney(r.equity)}
                </Td>
                <Td
                  numeric
                  sortValue={r.gainPct === null ? '' : Number(r.gainPct)}
                  className="tabular-nums"
                >
                  {r.gainPct === null ? (
                    <span className="text-ink-muted">—</span>
                  ) : (
                    <span className={signTone(r.gainPct)}>{formatPct(r.gainPct, true)}</span>
                  )}
                </Td>
                <Td numeric sortValue={Number(r.realizedPnl)} className="tabular-nums">
                  <Figure
                    label={`Realized P/L ${formatSignedMoney(r.realizedPnl)}`}
                    onOpen={detail('completed', 'Realized P/L')}
                  >
                    <span className={signTone(r.realizedPnl)}>
                      {formatSignedMoney(r.realizedPnl)}
                    </span>
                  </Figure>
                </Td>
                <Td numeric sortValue={rate ?? ''} className="tabular-nums">
                  {r.machine ? (
                    <SeeStates strategyId={r.strategyId} short />
                  ) : rate === null ? (
                    <span className="text-ink-muted">—</span>
                  ) : (
                    <Figure
                      label={`Win rate ${rate.toFixed(0)}%`}
                      onOpen={detail('completed', 'Win rate')}
                    >
                      {formatPct(rate.toFixed(0))}
                    </Figure>
                  )}
                </Td>
                <Td className="whitespace-nowrap">
                  {/* Shown on hover with a mouse, always on touch screens (brief §3.3). */}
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
                </Td>
              </tr>
            );
          })}
          {shown.length === 0 && (
            <tr>
              <td colSpan={21} className="px-3 py-4 text-sm text-ink-muted">
                No strategy in execution matches these filters.
              </td>
            </tr>
          )}
        </tbody>
      </Table>
      {paging && (
        <Pager page={paging.page} total={shown.length} noun="stopped runs" onPage={paging.onPage} />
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

/** A cycle count in its outcome's colour; a zero stays grey (N281). */
function Count({ n, tone, open }: { n: number; tone: string; open: () => void }) {
  return (
    <Td
      numeric
      sortValue={n}
      className={cx('font-semibold tabular-nums', n > 0 ? tone : 'text-ink-muted')}
    >
      <Figure label={String(n)} onOpen={open}>
        {n}
      </Figure>
    </Td>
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
    <Td numeric sortValue={Number(today.pnl)} className="tabular-nums">
      <span title={parts}>
        <Figure label={`Today's return ${formatSignedMoney(today.pnl)}`} onOpen={open}>
          <span className={cx('font-semibold', signTone(today.pnl))}>
            {formatSignedMoney(today.pnl)}
          </span>
        </Figure>
        <span
          className={cx(
            'block text-xs',
            today.pct === null ? 'text-ink-muted' : signTone(today.pct),
          )}
        >
          {today.pct === null ? '—' : formatPct(today.pct, true)}
        </span>
      </span>
    </Td>
  );
}
