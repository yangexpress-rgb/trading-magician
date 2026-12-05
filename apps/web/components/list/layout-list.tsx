'use client';

import { useCallback, useMemo, useState, type HTMLAttributes, type ReactNode } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { DataTable } from './data-table';
import { useListLayout } from './list-layouts';
import {
  dayIn,
  filtersFromParams,
  filtersToParams,
  type ColumnFilters,
  type ListColumn,
} from '@/lib/list-table';

/**
 * A list on the column table with its own saved layouts (list layouts brief
 * v0.2 §7 rollout, N596): the Layout button, header filters and widths. With
 * `addressPrefix` its header filters live in the page address under
 * `<prefix>.`, so a link keeps them; otherwise they last for the visit.
 */
export function LayoutList<R>({
  listId,
  label,
  columns,
  rows,
  rowKey,
  addressPrefix,
  timeZone,
  page,
  pageSize,
  footer,
  rowProps,
  empty,
  phoneStack = false,
  toolbar,
}: {
  /** The id its layouts are saved under, e.g. `performance.trades`. */
  listId: string;
  label: string;
  columns: readonly ListColumn<R>[];
  rows: readonly R[];
  rowKey: (row: R) => string;
  addressPrefix?: string | undefined;
  /** The viewer's zone, for date filters' quick ranges. */
  timeZone?: string | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
  footer?: ((total: number) => ReactNode) | undefined;
  rowProps?: ((row: R) => HTMLAttributes<HTMLTableRowElement>) | undefined;
  empty?: string | undefined;
  phoneStack?: boolean;
  /** More controls beside the Layout button. */
  toolbar?: ReactNode;
}) {
  const pathname = usePathname();
  const search = useSearchParams();
  // Outside the app (a test's static render) there are no search params.
  const query = search?.toString() ?? '';
  const [own, setOwn] = useState<ColumnFilters>({});
  const fromAddress = useMemo(
    () => (addressPrefix ? filtersFromParams(new URLSearchParams(query), addressPrefix) : null),
    [addressPrefix, query],
  );
  const filters = fromAddress ?? own;
  const setFilters = useCallback(
    (next: ColumnFilters) => {
      if (!addressPrefix) {
        setOwn(next);
        return;
      }
      const out = filtersToParams(new URLSearchParams(window.location.search), addressPrefix, next);
      // A paged list goes back to its first page.
      out.delete('page');
      const qs = out.toString();
      window.history.pushState(null, '', `${pathname}${qs ? `?${qs}` : ''}`);
    },
    [addressPrefix, pathname],
  );
  const layout = useListLayout(listId, columns, { filters, onFilters: setFilters });
  // The list waits for the saved layouts, so it never shows in the wrong one first: until
  // then its rows are laid out unseen (the space is kept, and a static render has them).
  if (!layout.ready)
    return (
      <div className="invisible" aria-hidden="true" data-layout-loading="">
        <DataTable
          label={label}
          columns={columns}
          rows={rows}
          rowKey={rowKey}
          page={page}
          pageSize={pageSize}
        />
      </div>
    );
  return (
    <DataTable
      label={label}
      columns={columns}
      rows={rows}
      rowKey={rowKey}
      page={page}
      pageSize={pageSize}
      footer={footer}
      filters={filters}
      onFilters={setFilters}
      today={dayIn(new Date(), timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone)}
      rememberAs={listId}
      columnTools
      layout={layout.layout}
      onWidth={layout.onWidth}
      sort={layout.sort}
      onSort={layout.onSort}
      toolbar={
        toolbar ? (
          <>
            {layout.toolbar}
            {toolbar}
          </>
        ) : (
          layout.toolbar
        )
      }
      rowProps={rowProps}
      empty={empty ?? 'No row matches these column filters.'}
      phoneStack={phoneStack}
    />
  );
}
