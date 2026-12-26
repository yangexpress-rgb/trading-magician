'use client';

import type { StrategySummary } from '@tm/db';
import {
  DISPLAY_STATUS_LABELS,
  formatDateTime,
  STRATEGY_CATEGORY_LABELS,
  type DisplayPreferences,
  type StrategyCategory,
} from '@tm/domain';
import { Badge, ModeBadge } from '@tm/ui';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { createContext, useContext, useEffect, useMemo } from 'react';
import { LayoutList } from '@/components/list/layout-list';
import { PAGE_SIZE, Pager, pageFrom } from '@/components/list/pager';
import {
  type SelectItem,
  ShareCheckAll,
  ShareCheckbox,
  useSelection,
} from '@/components/sharing/share-selection';
import { HoldingsLine } from '@/components/strategy/holdings-line';
import { PausedNote, RunStateBadge } from '@/components/strategy/run-state';
import { StrategyNameLink } from '@/components/strategy/strategy-name';
import { StrategyTypeTag } from '@/components/strategy/strategy-type';
import { DataEraBadge } from '@/components/strategy/data-era-badge';
import { StrategyStatusBadge } from '@/components/strategy-status-badge';
import { Signed } from '@/components/signed';
import { formatPct } from '@/lib/backtest-text';
import { dayIn, filterRows, filtersFromParams, type ListColumn } from '@/lib/list-table';
import { RowActions } from './row-actions';
import { TickerList } from '@/components/ticker/ticker';

/** The Strategy Lab list's id for saved layouts (N597). */
export const STRATEGY_LAB_LIST = 'lab.strategies';

/**
 * Every row can be ticked (N727): numbered ones for Share too, unnumbered ones
 * for the bulk Archive and Restore only (only numbered strategies are shared).
 */
const selectItem = (s: StrategySummary): SelectItem => ({
  source: { kind: 'lab', strategyId: s.id },
  label: s.labNumber ? `${s.labNumber} ${s.name}` : s.name,
  shareable: s.labNumber !== null,
  strategy: {
    id: s.id,
    labNumber: s.labNumber,
    name: s.name,
    running: s.status === 'actively_executing',
    archived: s.archivedAt !== null,
  },
});

/**
 * What a row trades (N790): a group strategy's universe ("S&P 500 members"),
 * never its anchor symbol, else its instruments.
 */
const assetsText = (s: StrategySummary): string | null =>
  s.universe ?? (s.instruments.length ? s.instruments.map((i) => i.symbol).join(', ') : null);

/** The rows the filter bar and the header filters keep, on every page, for select-all (N727). */
const MatchingRows = createContext<StrategySummary[]>([]);

function CheckAllMatching() {
  const rows = useContext(MatchingRows);
  return (
    <ShareCheckAll items={rows.map(selectItem)} noun="strategies" scope="that match the filters" />
  );
}

const RUN_LABELS = {
  queued: 'Queued',
  running: 'Running',
  failed: 'Failed',
  canceled: 'Canceled',
} as const;

function LatestBacktest({
  run,
  prefs,
}: {
  run: StrategySummary['latestBacktest'];
  prefs: DisplayPreferences;
}) {
  if (!run) return <span className="text-ink-muted">Not run</span>;
  if (run.status !== 'completed') {
    return <span className="text-ink-muted">{RUN_LABELS[run.status]}</span>;
  }
  return (
    <>
      <Signed value={run.netReturnPct} className="text-content">
        {formatPct(run.netReturnPct, true)}
      </Signed>
      {run.finishedAt && (
        <p className="mt-0.5 whitespace-nowrap text-xs text-ink-muted">
          {formatDateTime(run.finishedAt, prefs)}
        </p>
      )}
      {run.dataEra === 'iex' && (
        <p className="mt-0.5">
          <DataEraBadge era={run.dataEra} />
        </p>
      )}
    </>
  );
}

const backtestValue = (s: StrategySummary) =>
  s.latestBacktest?.status === 'completed' && s.latestBacktest.netReturnPct !== null
    ? Number(s.latestBacktest.netReturnPct)
    : null;

const vsSpyValue = (s: StrategySummary) => s.latestBacktest?.vsSpy?.differencePct ?? null;

/** N883: the latest back test's trades less SPY over the same days, with a dot for t above 2. */
function VsSpy({ run }: { run: StrategySummary['latestBacktest'] }) {
  const v = run?.vsSpy;
  if (!v) return <span className="text-ink-muted">—</span>;
  const clear = v.t !== null && v.t > 2;
  const words =
    v.t === null
      ? `${v.trades} trades, too few for a t value`
      : `${v.trades} trades, t ${v.t.toFixed(1)}`;
  return (
    <span title={words}>
      {clear && (
        <span role="img" aria-label="t above 2" className="mr-1 text-ok">
          ●
        </span>
      )}
      <Signed value={v.differencePct} className="text-content">
        {formatPct(String(v.differencePct), true)}
      </Signed>
    </span>
  );
}

function strategyColumns(prefs: DisplayPreferences, admin: boolean): ListColumn<StrategySummary>[] {
  return [
    {
      id: 'select',
      label: 'Select',
      header: <CheckAllMatching />,
      cell: (s) => <ShareCheckbox item={selectItem(s)} />,
    },
    {
      // Its own Lab number (ADR 0065, ADR 0068); never editable.
      id: 'number',
      label: 'Number',
      cellClassName: 'whitespace-nowrap font-mono text-xs',
      sortValue: (s) => s.labNumber,
      filter: { kind: 'values', value: (s) => s.labNumber },
      cell: (s) =>
        s.labNumber ? (
          <Link href={`/strategy-lab/${s.id}`}>{s.labNumber}</Link>
        ) : (
          <span className="text-ink-muted">—</span>
        ),
    },
    {
      // The theory it refers to; blank when it refers to none (ADR 0072).
      id: 'theory',
      label: 'Theory',
      cellClassName: 'whitespace-nowrap font-mono text-xs',
      sortValue: (s) => s.theoryNumber,
      filter: { kind: 'values', value: (s) => s.theoryNumber },
      cell: (s) =>
        s.theoryNumber && (
          <Link href={`/library/${s.theoryNumber}`} aria-label={`Theory ${s.theoryNumber}`}>
            {s.theoryNumber}
          </Link>
        ),
    },
    {
      // Wide enough that names wrap onto two lines, not five (N399).
      id: 'name',
      label: 'Name',
      cellClassName: 'min-w-56',
      sortValue: (s) => s.name.toLowerCase(),
      filter: { kind: 'values', value: (s) => s.name },
      cell: (s) => (
        <>
          {/* A click opens it; a double-click renames it (N190). */}
          <StrategyNameLink
            strategyId={s.id}
            name={s.name}
            rowVersion={s.rowVersion}
            href={`/strategy-lab/${s.id}`}
            className="font-medium"
          />
          {s.archivedAt && (
            <Badge tone="neutral" className="ml-2">
              Archived
            </Badge>
          )}
          {s.shared && (
            <Badge tone="info" icon={false} className="ml-2">
              Shared
            </Badge>
          )}
          {s.tags.length > 0 && (
            <p className="mt-0.5 text-xs text-ink-muted">{s.tags.join(' · ')}</p>
          )}
          {/* What each running or paused run holds (N410). */}
          {s.runs.map(
            (r) =>
              r.holdings && (
                <HoldingsLine
                  key={r.runtimeId}
                  holdings={r.holdings}
                  account={
                    s.runs.length > 1 ? { name: r.accountName, mode: r.accountMode } : undefined
                  }
                />
              ),
          )}
        </>
      ),
    },
    {
      // Its type, from its rules (N413), in a column of its own (N414).
      id: 'type',
      label: 'Type',
      cellClassName: 'whitespace-nowrap',
      sortValue: (s) => STRATEGY_CATEGORY_LABELS[s.category],
      filter: {
        kind: 'values',
        value: (s) => s.category,
        label: (v) => STRATEGY_CATEGORY_LABELS[v as StrategyCategory] ?? v,
      },
      cell: (s) => <StrategyTypeTag category={s.category} />,
    },
    {
      id: 'status',
      label: 'Status',
      sortValue: (s) => DISPLAY_STATUS_LABELS[s.displayStatus],
      filter: { kind: 'values', value: (s) => DISPLAY_STATUS_LABELS[s.displayStatus] },
      cell: (s) => (
        <>
          {/* A paused run shows here too, with its reason (N286). */}
          <span className="inline-flex flex-wrap gap-1">
            <StrategyStatusBadge status={s.displayStatus} />
            <RunStateBadge run={s.run} />
          </span>
          <PausedNote strategyId={s.id} run={s.run} />
          {s.runs.length > 1 && (
            <p className="mt-1 text-xs text-ink-muted">Runs on {s.runs.length} accounts</p>
          )}
        </>
      ),
    },
    {
      id: 'assets',
      label: 'Assets',
      cellClassName: 'text-xs',
      sortValue: assetsText,
      filter: { kind: 'values', value: assetsText },
      cell: (s) =>
        s.universe ? (
          <span data-testid="strategy-universe">{s.universe}</span>
        ) : s.instruments.length ? (
          <TickerList symbols={s.instruments.map((i) => i.symbol)} />
        ) : (
          '—'
        ),
    },
    {
      id: 'version',
      label: 'Version',
      sortValue: (s) => s.currentVersionNo,
      filter: { kind: 'number', value: (s) => s.currentVersionNo },
      cell: (s) => (s.currentVersionNo ? `v${s.currentVersionNo}` : 'Draft'),
    },
    {
      id: 'account',
      label: 'Account',
      sortValue: (s) => s.accountMode,
      filter: {
        kind: 'values',
        value: (s) => s.accountMode,
        label: (v) => (v === 'paper' ? 'Paper' : v === 'live' ? 'Live' : v),
      },
      cell: (s) => (s.accountMode ? <ModeBadge mode={s.accountMode} /> : '—'),
    },
    {
      id: 'backtest',
      label: 'Latest back test',
      numeric: true,
      sortValue: backtestValue,
      filter: { kind: 'number', value: backtestValue, pnl: true },
      cell: (s) => <LatestBacktest run={s.latestBacktest} prefs={prefs} />,
    },
    {
      id: 'vs-spy',
      label: 'vs SPY per trade',
      numeric: true,
      sortValue: vsSpyValue,
      cell: (s) => <VsSpy run={s.latestBacktest} />,
    },
    {
      // The time zone is in the tooltip, so the column fits (N399).
      id: 'updated',
      label: 'Updated',
      header: <span title={`Times in ${prefs.timeZone}`}>Updated</span>,
      cellClassName: 'whitespace-nowrap text-content',
      sortValue: (s) => new Date(s.updatedAt).getTime(),
      filter: { kind: 'date', value: (s) => dayIn(new Date(s.updatedAt), prefs.timeZone) },
      cell: (s) => formatDateTime(s.updatedAt, prefs),
    },
    {
      id: 'actions',
      label: 'Actions',
      header: <span className="sr-only">Actions</span>,
      cellClassName: 'text-right',
      cell: (s) => (
        <RowActions
          strategy={{
            id: s.id,
            name: s.name,
            status: s.status,
            archived: s.archivedAt !== null,
            rowVersion: s.rowVersion,
            labNumber: s.labNumber,
          }}
          isAdmin={admin}
        />
      ),
    },
  ];
}

/**
 * Strategy Lab's list on the column table (list layouts rollout, N597). Every
 * strategy the filter bar keeps is here, so sorting and header filters cover
 * them all before the page of 50 is cut; header filters live in the address
 * under `sl.`.
 */
export function StrategiesTable({
  items,
  prefs,
  admin,
}: {
  items: StrategySummary[];
  prefs: DisplayPreferences;
  admin: boolean;
}) {
  const pathname = usePathname();
  const search = useSearchParams();
  const page = pageFrom(search.get('page') ?? undefined);
  const columns = useMemo(() => strategyColumns(prefs, admin), [prefs, admin]);
  // Select-all takes what the header filters keep too, not only this page (N727).
  const query = search?.toString() ?? '';
  const matching = useMemo(
    () =>
      filterRows(
        items,
        columns,
        filtersFromParams(new URLSearchParams(query), 'sl'),
        dayIn(new Date(), prefs.timeZone),
      ),
    [items, columns, query, prefs.timeZone],
  );
  // A row a filter hides leaves the selection, so a bulk action only ever
  // touches rows the list still shows (N727).
  const { selected, set } = useSelection();
  useEffect(() => {
    const kept = new Set(matching.map((s) => s.id));
    const gone = [...selected.values()].filter((i) => i.strategy && !kept.has(i.strategy.id));
    if (gone.length > 0) set(gone, false);
  }, [matching, selected, set]);
  const toPage = (p: number) => {
    const params = new URLSearchParams(window.location.search);
    if (p > 1) params.set('page', String(p));
    else params.delete('page');
    const qs = params.toString();
    window.history.pushState(null, '', `${pathname}${qs ? `?${qs}` : ''}`);
  };
  return (
    <MatchingRows.Provider value={matching}>
      <LayoutList
        listId={STRATEGY_LAB_LIST}
        label="Strategies"
        columns={columns}
        rows={items}
        rowKey={(s) => s.id}
        addressPrefix="sl"
        timeZone={prefs.timeZone}
        page={page}
        pageSize={PAGE_SIZE}
        footer={(total) => <Pager page={page} total={total} noun="strategies" onPage={toPage} />}
      />
    </MatchingRows.Provider>
  );
}
