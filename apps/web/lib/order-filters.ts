import { listOrdersQuery, type OrderSortDto, type OrderViewDto } from '@tm/contracts';

/**
 * The Orders page's filters and their URL parameters.
 *
 * This module is deliberately NOT a client module: the server page reads a
 * link's filters with `parseOrderFilters` on first load, and the browser
 * writes them back with `filtersToSearch`. When these lived in the
 * `'use client'` hook file, the server saw only a client reference, read no
 * parameter at all, and every Orders link (notifications, "This strategy's
 * orders") opened unfiltered.
 */
export interface OrderFilters {
  view: OrderViewDto;
  strategyId?: string | undefined;
  runtimeId?: string | undefined;
  cycleId?: string | undefined;
  phase?: 'entry' | 'exit' | 'flatten' | undefined;
  instrumentId?: string | undefined;
  /** One account's orders, runs and positions (N309). */
  accountId?: string | undefined;
  /** Strategies of one type, Options or Stock-ETF (N413): orders, runs and positions. */
  type?: 'options' | 'stock_etf' | undefined;
  from?: string | undefined;
  to?: string | undefined;
  /** The page of orders, from 1, 50 to a page (N399). */
  page?: string | undefined;
  /** The column the whole list is sorted by, on the server; newest submitted first without one. */
  sort?: OrderSortDto | undefined;
  dir?: 'asc' | 'desc' | undefined;
}

/** URL parameter for each filter, so a filtered view can be bookmarked and shared. */
export const FILTER_PARAMS = {
  view: 'view',
  strategyId: 'strategy',
  runtimeId: 'runtime',
  cycleId: 'cycle',
  phase: 'phase',
  instrumentId: 'asset',
  accountId: 'account',
  type: 'type',
  from: 'from',
  to: 'to',
  page: 'page',
  sort: 'sort',
  dir: 'dir',
} as const satisfies Record<keyof OrderFilters, string>;

/**
 * The address prefixes of each Execution list's column filters, one per list
 * so a column id means one list's column: `cy.reason=v:Take%20profit`.
 */
export const COLUMN_FILTER_PREFIXES = ['cy', 'st', 'or', 'po', 'sc'] as const;

const PAGE_RE = /^[1-9]\d{0,5}$/;

/**
 * The filters a link asks for. Unknown or malformed values are dropped, not
 * errors, so an old or hand-edited link still opens the page.
 */
export function parseOrderFilters(get: (param: string) => string | undefined): OrderFilters {
  const filters: OrderFilters = { view: 'all' };
  for (const [key, param] of Object.entries(FILTER_PARAMS) as [keyof OrderFilters, string][]) {
    const value = get(param)?.trim();
    if (!value) continue;
    if (key === 'page') {
      if (PAGE_RE.test(value) && value !== '1') filters.page = value;
      continue;
    }
    if (listOrdersQuery.safeParse({ [key]: value }).success) {
      Object.assign(filters, { [key]: value });
    }
  }
  return filters;
}

/** The query string for these filters, keeping `started` (the just-started highlight). */
export function filtersToSearch(f: OrderFilters, keep: URLSearchParams): string {
  const params = new URLSearchParams();
  for (const key of ['started']) {
    const v = keep.get(key);
    if (v) params.set(key, v);
  }
  // Column filters (list layouts brief v0.2 §1) stay while the bar changes.
  keep.forEach((v, key) => {
    if (COLUMN_FILTER_PREFIXES.some((p) => key.startsWith(`${p}.`))) params.set(key, v);
  });
  for (const [key, param] of Object.entries(FILTER_PARAMS) as [keyof OrderFilters, string][]) {
    const value = f[key];
    if (value && !(key === 'view' && value === 'all')) params.set(param, value);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}
