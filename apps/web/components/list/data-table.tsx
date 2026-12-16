'use client';

import { cx, PHONE_QUERY } from '@tm/ui';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { ColumnFilterPanel } from './column-filter-panel';
import { useToolbarSlot } from './toolbar-slot';
import {
  clampWidth,
  distinctValues,
  MAX_WIDTH,
  MIN_WIDTH,
  isFilterSet,
  nextListSort,
  parseListSort,
  viewRows,
  type ColumnFilter,
  type ColumnFilters,
  type ListColumn,
  type ListSort,
  type ValueCount,
} from '@/lib/list-table';

const SORT_PREFIX = 'tm.listSort.';

/** How long a click on a filterable header waits for a second click (brief v0.2 §5). */
export const DOUBLE_CLICK_WAIT = 250;

/** Which columns show, in what order, at what widths: a layout applied to the registry. */
export interface ShownLayout {
  /** Visible column ids, left to right. */
  order: readonly string[];
  /** Widths in pixels by column id; a column without one keeps its shipped width or the browser's. */
  widths: Readonly<Record<string, number>>;
}

/** The columns a layout shows, in its order; every registry column not hidden without one. */
export function shownColumns<R>(
  columns: readonly ListColumn<R>[],
  layout: ShownLayout | undefined,
): ListColumn<R>[] {
  if (!layout) return columns.filter((c) => !c.hidden);
  const byId = new Map(columns.map((c) => [c.id, c]));
  return layout.order.flatMap((id) => {
    const c = byId.get(id);
    return c ? [c] : [];
  });
}

const fixedBox = (w: number | undefined) => (w === undefined ? null : { width: w });

/**
 * A list the server filters, sorts and pages (Orders, N594): the rows arrive
 * as the page to show, `total` is how many the filters keep, and a column's
 * filter values are read from the server over every row, not this page.
 */
export interface ServerList {
  total: number;
  values: (col: string) => Promise<ValueCount[]>;
}

/** Today (YYYY-MM-DD) on this computer's calendar. */
function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * A list drawn from its column registry (list layouts brief v0.2 §3). It
 * filters every row, sorts them by a column id (remembered per list in this
 * browser), then shows the page, so a sort or a filter always covers the
 * whole list. With `columnTools`, each header also has a filter (funnel or
 * double-click on the label) and a drag handle to change its width.
 */
export function DataTable<R>({
  label,
  columns,
  rows,
  rowKey,
  page,
  pageSize,
  footer,
  filters: givenFilters,
  onFilters,
  today = localToday(),
  rememberAs,
  sort: givenSort,
  onSort,
  layout,
  onWidth,
  columnTools = false,
  phoneStack = false,
  toolbar,
  rowProps,
  empty = 'No row matches these column filters.',
  server,
}: {
  label: string;
  columns: readonly ListColumn<R>[];
  rows: readonly R[];
  rowKey: (row: R) => string;
  /** The page to show (from 1), `pageSize` rows to a page; every row without it. */
  page?: number | undefined;
  pageSize?: number | undefined;
  /** Under the table, given how many rows the filters keep (the pager). */
  footer?: ((total: number) => ReactNode) | undefined;
  /** Column filters, when the page keeps them (in its address); kept here otherwise. */
  filters?: ColumnFilters | undefined;
  onFilters?: ((filters: ColumnFilters) => void) | undefined;
  /** Today in the viewer's zone, for date filters' quick ranges. */
  today?: string | undefined;
  /** The name the sort is remembered under in this browser; the label without one. */
  rememberAs?: string | undefined;
  /** The sort, when a saved layout keeps it (N592); remembered in this browser otherwise. */
  sort?: readonly ListSort[] | undefined;
  onSort?: ((sort: ListSort[]) => void) | undefined;
  layout?: ShownLayout | undefined;
  /** A column's width was dragged or fitted; without it widths last for this visit. */
  onWidth?: ((id: string, width: number) => void) | undefined;
  /** Funnels, double-click filters and width handles on the headers. */
  columnTools?: boolean;
  /** On phones each row becomes a block, every cell under its column's name. */
  phoneStack?: boolean;
  /** Controls beside the list (the Layout button). */
  toolbar?: ReactNode;
  /** Extra attributes for a row: a drill-in on double-click, a highlight. */
  rowProps?: ((row: R) => HTMLAttributes<HTMLTableRowElement>) | undefined;
  /** What an empty table says. */
  empty?: string;
  /** The server filters, sorts and pages this list; `rows` is the page as it comes. */
  server?: ServerList | undefined;
}) {
  const [ownFilters, setOwnFilters] = useState<ColumnFilters>({});
  const filters = givenFilters ?? ownFilters;
  const setFilters = useCallback(
    (next: ColumnFilters) => (onFilters ? onFilters(next) : setOwnFilters(next)),
    [onFilters],
  );
  const [ownWidths, setOwnWidths] = useState<Record<string, number>>({});
  const sortKey = SORT_PREFIX + (rememberAs ?? label);
  const [ownSort, setSortState] = useState<ListSort[]>([]);
  const sort = givenSort ?? ownSort;
  const [openFilter, setOpenFilter] = useState<string | null>(null);
  const tableRef = useRef<HTMLTableElement>(null);

  // The remembered sort, read once the page is in the browser.
  useEffect(() => {
    try {
      setSortState(parseListSort(window.localStorage.getItem(sortKey)));
    } catch {
      setSortState([]);
    }
  }, [sortKey]);

  const setSort = useCallback(
    (next: ListSort[]) => {
      if (onSort) {
        onSort(next);
        return;
      }
      setSortState(next);
      try {
        if (next.length > 0) window.localStorage.setItem(sortKey, JSON.stringify(next));
        else window.localStorage.removeItem(sortKey);
      } catch {
        // Storage can be blocked; the sort still applies on this page.
      }
    },
    [sortKey, onSort],
  );

  const shown = shownColumns(columns, layout);
  /** A width set by dragging or a layout: the column is exactly that wide. */
  const widthOf = (c: ListColumn<R>) => (layout ? layout.widths[c.id] : ownWidths[c.id]);
  /** The box a cell's content sits in: a set width, else the shipped width as a limit. */
  const boxOf = (c: ListColumn<R>) => {
    const w = widthOf(c);
    return w !== undefined ? { width: w } : c.width !== undefined ? { maxWidth: c.width } : null;
  };
  const { shown: pageRows, total } = useMemo(
    () =>
      server
        ? { shown: [...rows], total: server.total }
        : viewRows(rows, columns, filters, sort, today, page, pageSize),
    [rows, columns, filters, sort, today, page, pageSize, server],
  );
  // A server list's filter values, read when its panel opens.
  const [served, setServed] = useState<{ col: string; values: ValueCount[] } | null>(null);
  const serverValues = server?.values;
  useEffect(() => {
    if (!openFilter || !serverValues) return;
    let live = true;
    setServed(null);
    serverValues(openFilter)
      .then((values) => live && setServed({ col: openFilter, values }))
      .catch(() => live && setServed({ col: openFilter, values: [] }));
    return () => {
      live = false;
    };
  }, [openFilter, serverValues]);
  const filterCount = shown.filter((c) => isFilterSet(filters[c.id])).length;
  // The Layout controls go on the page's filter row when it offers a place (N602).
  const slot = useToolbarSlot(toolbar ? (rememberAs ?? label) : null);
  const hiddenFilters = columns.filter(
    (c) => isFilterSet(filters[c.id]) && !shown.some((s) => s.id === c.id),
  );

  const setWidth = (id: string, w: number) => {
    const width = clampWidth(w);
    // With a layout the width lives there (N590); otherwise for this visit.
    if (!layout) setOwnWidths((all) => ({ ...all, [id]: width }));
    onWidth?.(id, width);
  };

  // Phones: CSS stacks each row, every cell under its column's name.
  useEffect(() => {
    const table = tableRef.current;
    if (!table || !phoneStack) return;
    const list = window.matchMedia(PHONE_QUERY);
    const apply = () =>
      list.matches
        ? table.setAttribute('data-phone-table', '')
        : table.removeAttribute('data-phone-table');
    apply();
    list.addEventListener('change', apply);
    return () => list.removeEventListener('change', apply);
  }, [phoneStack]);

  const open = openFilter ? columns.find((c) => c.id === openFilter) : undefined;

  return (
    <div className="space-y-2">
      {toolbar && slot && createPortal(toolbar, slot)}
      {((toolbar && !slot) || filterCount > 0 || hiddenFilters.length > 0) && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-ink-muted">
          {!slot && toolbar}
          {(filterCount > 0 || hiddenFilters.length > 0) && (
            <p role="status" className="flex flex-wrap items-center gap-2">
              <span>
                Showing {total}
                {server ? '' : ` of ${rows.length}`}, filtered by{' '}
                {[...shown, ...hiddenFilters]
                  .filter((c) => isFilterSet(filters[c.id]))
                  .map((c) => c.label)
                  .join(', ')}
                .
              </span>
              <button
                type="button"
                className="rounded px-1 underline hover:text-ink"
                onClick={() => setFilters({})}
              >
                Clear column filters
              </button>
            </p>
          )}
        </div>
      )}
      {shown.length === 0 ? (
        <p className="rounded-lg border border-line bg-surface px-3 py-4 text-sm text-ink-muted">
          No column is shown. Tick at least one under Layout.
        </p>
      ) : (
        <>
          {/* Focusable so keyboard users can scroll a table wider than the screen; `relative`
          keeps absolutely placed header bits inside the box (N567). */}
          <div
            tabIndex={0}
            role="group"
            aria-label={label}
            className="relative overflow-x-auto rounded-lg border border-line bg-surface"
          >
            <table ref={tableRef} aria-label={label} className="w-full border-collapse text-sm">
              <thead>
                <tr>
                  {shown.map((c) => (
                    <HeaderCell
                      key={c.id}
                      column={c}
                      width={widthOf(c)}
                      box={fixedBox(widthOf(c))}
                      sort={sort}
                      filtered={isFilterSet(filters[c.id])}
                      tools={columnTools}
                      onSort={(next) => setSort(next)}
                      onOpenFilter={() => setOpenFilter(c.id)}
                      onWidth={(w) => setWidth(c.id, w)}
                      tableRef={tableRef}
                    />
                  ))}
                </tr>
              </thead>
              <tbody>
                {pageRows.map((r) => (
                  <tr key={rowKey(r)} {...rowProps?.(r)}>
                    {shown.map((c) => {
                      const box = boxOf(c);
                      return (
                        <td
                          key={c.id}
                          data-col={c.id}
                          data-label={phoneStack ? c.label : undefined}
                          className={cx(
                            'border-b border-line px-3 py-2 align-middle text-content',
                            // A number never wraps, so a sign stays with its figure (N286).
                            c.numeric && 'text-right whitespace-nowrap',
                            c.cellClassName,
                          )}
                        >
                          {box === null ? (
                            c.cell(r)
                          ) : (
                            <div data-fit style={box} className="truncate">
                              {c.cell(r)}
                            </div>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
                {pageRows.length === 0 && (
                  <tr>
                    <td colSpan={shown.length} className="px-3 py-4 text-sm text-ink-muted">
                      {empty}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
      {footer?.(total)}
      {open && open.filter && (
        <ColumnFilterPanel
          column={open}
          anchor={tableRef.current?.querySelector<HTMLElement>(`th[data-col="${open.id}"]`) ?? null}
          filter={filters[open.id]}
          values={
            server
              ? served?.col === open.id
                ? served.values
                : []
              : distinctValues(rows, columns, filters, open.id, today)
          }
          loading={server !== undefined && served?.col !== open.id}
          today={today}
          onApply={(f: ColumnFilter | undefined) => {
            const rest = Object.fromEntries(
              Object.entries(filters).filter(([id]) => id !== open.id),
            );
            setFilters(f && isFilterSet(f) ? { ...rest, [open.id]: f } : rest);
            setOpenFilter(null);
          }}
          onClose={() => setOpenFilter(null)}
        />
      )}
    </div>
  );
}

/**
 * A column header: the label sorts; on a filterable column a click waits
 * briefly so a double-click can open the filter instead, leaving the sort as
 * it was (brief v0.2 §5). The funnel opens the same filter for keyboard and
 * touch; the right edge drags the width, and a double-click there fits it.
 */
function HeaderCell<R>({
  column: c,
  width,
  box,
  sort,
  filtered,
  tools,
  onSort,
  onOpenFilter,
  onWidth,
  tableRef,
}: {
  column: ListColumn<R>;
  /** A set width (dragged or from the layout). */
  width: number | undefined;
  /** The label's box: the set width, or the shipped width as a limit. */
  box: { width: number } | { maxWidth: number } | null;
  sort: readonly ListSort[];
  filtered: boolean;
  tools: boolean;
  onSort: (next: ListSort[]) => void;
  onOpenFilter: () => void;
  onWidth: (width: number) => void;
  tableRef: React.RefObject<HTMLTableElement | null>;
}) {
  const sortable = c.sortValue !== undefined;
  const filterable = tools && c.filter !== undefined;
  const rank = sort.findIndex((k) => k.col === c.id);
  const dir = sort[rank]?.dir ?? null;
  /** The second sort is marked so it reads as "then by". */
  const second = rank === 1;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const before = useRef<ListSort[]>([]);
  const fired = useRef(false);
  const thRef = useRef<HTMLTableCellElement>(null);
  const handleId = useId();
  useEffect(() => () => (timer.current ? clearTimeout(timer.current) : undefined), []);
  // The width handle says how wide the column is, set or as drawn (a separator that
  // takes focus must carry its value).
  const [drawn, setDrawn] = useState<number | null>(null);
  useEffect(() => {
    const th = thRef.current;
    if (th) setDrawn(clampWidth(th.getBoundingClientRect().width - 24));
  }, [width]);

  /** Shift+click sets the second sort ("then by"). */
  const sortNow = (then: boolean) => onSort(nextListSort(sort, c.id, then));
  const onLabelClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    const then = e.shiftKey;
    // Keyboard (detail 0) and columns without a filter sort at once.
    if (!filterable || e.detail === 0) {
      if (sortable) sortNow(then);
      return;
    }
    if (e.detail === 1) {
      before.current = [...sort];
      fired.current = false;
      timer.current = setTimeout(() => {
        timer.current = null;
        fired.current = true;
        if (sortable) sortNow(then);
      }, DOUBLE_CLICK_WAIT);
      return;
    }
    // The second click of a double-click: the sort stays as it was.
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (fired.current) onSort(before.current);
    fired.current = false;
    onOpenFilter();
  };

  const mark = sortable ? (
    // Drawn by CSS, so the header's text stays its label (copying, tests, readers).
    <span
      aria-hidden
      data-mark={(dir === 'desc' ? '▼' : dir === 'asc' ? '▲' : '↕') + (second ? '2' : '')}
      className={cx(
        'absolute top-1/2 -translate-y-1/2 text-center text-[0.65rem] before:content-[attr(data-mark)]',
        second ? 'w-3' : 'w-2',
        c.numeric ? (second ? '-left-4' : '-left-3') : second ? '-right-4' : '-right-3',
        !dir && 'opacity-30',
      )}
    />
  ) : null;

  const text = c.header ?? c.label;
  const labelEl =
    sortable || filterable ? (
      <button
        type="button"
        onClick={onLabelClick}
        onMouseDown={(e) => {
          // A double-click selects no text in the header.
          if (e.detail > 1) e.preventDefault();
        }}
        onKeyDown={(e) => {
          if (filterable && e.altKey && e.key === 'ArrowDown') {
            e.preventDefault();
            onOpenFilter();
          }
        }}
        title={
          [
            sortable
              ? dir === null
                ? 'Sort high to low'
                : dir === 'desc'
                  ? 'Sort low to high'
                  : 'Back to the list order'
              : null,
            sortable ? 'Shift+click to sort by it second' : null,
            filterable ? 'double-click to filter' : null,
          ]
            .filter(Boolean)
            .join('; ') || undefined
        }
        className={cx(
          'relative rounded font-[inherit] tracking-[inherit] select-none [text-transform:inherit] hover:text-ink',
          c.numeric ? 'text-right' : 'text-left',
          (dir || filtered) && 'text-ink',
        )}
      >
        {c.numeric && mark}
        {text}
        {!c.numeric && mark}
      </button>
    ) : (
      text
    );

  // Drag the right edge to resize; arrow keys on the focused edge step 16 px.
  const startDrag = (e: React.PointerEvent<HTMLSpanElement>) => {
    const th = thRef.current;
    if (!th) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = width ?? th.getBoundingClientRect().width - 24;
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => onWidth(startW + ev.clientX - startX);
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
  };
  const fit = () => {
    const table = tableRef.current;
    if (!table) return;
    let natural = 0;
    for (const cell of Array.from(
      table.querySelectorAll<HTMLElement>(`[data-col="${CSS.escape(c.id)}"]`),
    )) {
      const inner = cell.querySelector<HTMLElement>('[data-fit]');
      const style = getComputedStyle(cell);
      const pad = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      natural = Math.max(natural, inner ? inner.scrollWidth : cell.scrollWidth - pad);
    }
    if (natural > 0) onWidth(natural + 2);
  };

  return (
    <th
      ref={thRef}
      scope="col"
      data-col={c.id}
      aria-sort={
        sortable ? (dir === null ? 'none' : dir === 'asc' ? 'ascending' : 'descending') : undefined
      }
      className={cx(
        'relative border-b border-line bg-surface-2 px-3 py-2 text-xs font-semibold tracking-wide text-ink-muted uppercase',
        c.numeric ? 'text-right' : 'text-left',
        filterable && 'align-bottom',
      )}
    >
      <span className={cx('flex flex-col gap-0.5', c.numeric ? 'items-end' : 'items-start')}>
        {box === null ? (
          labelEl
        ) : (
          <span data-fit style={box} className={cx('block truncate', c.numeric && 'text-right')}>
            {labelEl}
          </span>
        )}
        {filterable && (
          <button
            type="button"
            aria-label={`Filter by ${c.label}`}
            aria-haspopup="dialog"
            aria-pressed={filtered}
            title={filtered ? `Filtered by ${c.label}` : `Filter by ${c.label}`}
            onClick={onOpenFilter}
            className={cx(
              'inline-flex size-5 shrink-0 items-center justify-center rounded hover:bg-surface hover:text-ink',
              filtered ? 'text-accent' : 'opacity-50 hover:opacity-100',
            )}
          >
            <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
              <path
                d="M2 3h12l-4.5 5.5V13l-3 1.5v-6z"
                fill={filtered ? 'currentColor' : 'none'}
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
      </span>
      {tools && (
        <span
          id={handleId}
          role="separator"
          aria-orientation="vertical"
          aria-label={`Width of ${c.label}`}
          aria-valuenow={width ?? drawn ?? MIN_WIDTH}
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={MAX_WIDTH}
          tabIndex={0}
          title="Drag to change the width; double-click to fit"
          onPointerDown={startDrag}
          onDoubleClick={fit}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            const now = width ?? (thRef.current?.getBoundingClientRect().width ?? 120) - 24;
            onWidth(now + (e.key === 'ArrowRight' ? 16 : -16));
          }}
          className="absolute top-0 right-0 h-full w-1.5 cursor-col-resize touch-none hover:bg-accent/40 focus-visible:bg-accent/40"
        />
      )}
    </th>
  );
}
