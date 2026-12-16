/**
 * The column-described table's pure parts (list layouts brief v0.2 §3): a
 * list's columns as data, and the pipeline every list shares — filter the
 * whole row set, sort it by a column id, then cut it into pages. Nothing here
 * reads the page; the component in data-table.tsx draws the result.
 */

import type { ReactNode } from 'react';
import { compareValues, type CellValue, type SortDir } from '@tm/ui';

export type { SortDir };

/** The sort a list shows: a column id and a direction, never a position. */
export interface ListSort {
  col: string;
  dir: SortDir;
}

/** How a column filters (brief §5): by its values, a number range, or dates. */
export type ColumnFilterSpec<R> =
  | {
      kind: 'values';
      /** The value a row is filtered by; null rows show as "(blank)". */
      value: (row: R) => string | null;
      /** How a value reads in the filter, when the value is a code (a status, a side). */
      label?: (value: string) => string;
    }
  | {
      kind: 'number';
      value: (row: R) => number | null;
      /** A profit or loss: the panel adds Gains and Losses. */
      pnl?: boolean;
    }
  | {
      kind: 'date';
      /** The row's calendar day (YYYY-MM-DD) in the viewer's time zone, or null. */
      value: (row: R) => string | null;
      /** A quick choice for rows with no date, named for the list ("No entry yet"). */
      blankLabel?: string;
    };

/** One column of a list's registry. */
export interface ListColumn<R> {
  /** Stable id: layouts, sorts and filters refer to the column by it. */
  id: string;
  /** The header's text, also its name in the Layout panel. */
  label: string;
  /** What the header shows when not just the label (a screen-reader-only label). */
  header?: ReactNode;
  numeric?: boolean;
  cell: (row: R) => ReactNode;
  cellClassName?: string;
  /** What the column sorts by; without it the header doesn't sort. */
  sortValue?: (row: R) => CellValue;
  /** How the column filters; without it the header offers no filter. */
  filter?: ColumnFilterSpec<R>;
  /**
   * The shipped width in pixels, for a column whose text is cut to fit
   * (a name, a reason). Without one the browser sizes the column.
   */
  width?: number;
  /** Shipped hidden: the column starts out of System default, still in the Layout panel. */
  hidden?: boolean;
}

/** A column filter's settings, as kept in the page address. */
export type ColumnFilter =
  | { kind: 'values'; values: readonly string[] }
  | {
      kind: 'number';
      values?: readonly number[];
      min?: number;
      max?: number;
      sign?: 'gains' | 'losses';
    }
  | { kind: 'date'; preset?: DatePreset; from?: string; to?: string; blank?: boolean };

export type ColumnFilters = Readonly<Record<string, ColumnFilter>>;

export const DATE_PRESETS = ['1D', '1W', '1M', '3M', 'YTD'] as const;
export type DatePreset = (typeof DATE_PRESETS)[number];

/** Width bounds for a dragged column (brief §5). */
export const MIN_WIDTH = 48;
export const MAX_WIDTH = 640;

export const clampWidth = (w: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, w)));

/** "(blank)" stands for a row with no value in a values filter. */
export const BLANK = '';

/** A list sorts by at most two columns: the first, then the second for ties. */
export const MAX_SORT_KEYS = 2;

/**
 * A header click (N735's order): high to low, then low to high, then the
 * list's own order. With `then` (Shift+click) the click sets the second sort,
 * keeping the first; the second goes when the first does.
 */
export function nextListSort(current: readonly ListSort[], col: string, then = false): ListSort[] {
  const [first, second] = current;
  const cycle = (s: ListSort | undefined): ListSort | null =>
    s?.col !== col ? { col, dir: 'desc' } : s.dir === 'desc' ? { col, dir: 'asc' } : null;
  if (!then || !first || first.col === col) {
    const next = cycle(first?.col === col ? first : undefined);
    if (!next) return [];
    // Changing the first sort keeps the second unless it is the same column.
    return second && second.col !== col && first?.col === col ? [next, second] : [next];
  }
  const next = cycle(second?.col === col ? second : undefined);
  return next ? [first, next] : [first];
}

/** A remembered or saved sort (one key or a list of up to two), or none. */
export function parseListSort(raw: string | null): ListSort[] {
  if (!raw) return [];
  try {
    return toListSort(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** Keeps only well-formed sort keys, distinct columns, at most two. */
export function toListSort(v: unknown): ListSort[] {
  const keys = Array.isArray(v) ? v : [v];
  const out: ListSort[] = [];
  for (const k of keys as Partial<ListSort>[]) {
    if (
      k &&
      typeof k.col === 'string' &&
      k.col !== '' &&
      (k.dir === 'asc' || k.dir === 'desc') &&
      !out.some((o) => o.col === k.col)
    ) {
      out.push({ col: k.col, dir: k.dir });
    }
    if (out.length === MAX_SORT_KEYS) break;
  }
  return out;
}

/** Whether a filter narrows anything. */
export function isFilterSet(f: ColumnFilter | undefined): boolean {
  if (!f) return false;
  if (f.kind === 'values') return f.values.length > 0;
  if (f.kind === 'number')
    return (
      (f.values?.length ?? 0) > 0 ||
      f.min !== undefined ||
      f.max !== undefined ||
      f.sign !== undefined
    );
  return f.blank === true || f.preset !== undefined || f.from !== undefined || f.to !== undefined;
}

/** YYYY-MM-DD minus whole days or months, on the calendar. */
function shift(day: string, days: number, months = 0): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const at = new Date(Date.UTC(y, m - 1 - months, d - days));
  return at.toISOString().slice(0, 10);
}

/** The first and last day a date filter keeps, given today in the viewer's zone. */
export function dateBounds(f: ColumnFilter & { kind: 'date' }, today: string): [string, string] {
  if (f.preset) {
    const from =
      f.preset === '1D'
        ? today
        : f.preset === '1W'
          ? shift(today, 6)
          : f.preset === '1M'
            ? shift(today, 0, 1)
            : f.preset === '3M'
              ? shift(today, 0, 3)
              : `${today.slice(0, 4)}-01-01`;
    return [from, today];
  }
  return [f.from ?? '0000-01-01', f.to ?? '9999-12-31'];
}

/** Whether `row` passes the filter `f` set on column `col`. */
export function passes<R>(col: ListColumn<R>, f: ColumnFilter, row: R, today: string): boolean {
  const spec = col.filter;
  if (!spec || !isFilterSet(f)) return true;
  if (spec.kind === 'values' && f.kind === 'values') {
    return f.values.includes(spec.value(row) ?? BLANK);
  }
  if (spec.kind === 'number' && f.kind === 'number') {
    const v = spec.value(row);
    if (v === null) return false;
    if (f.values && f.values.length > 0 && !f.values.includes(v)) return false;
    if (f.min !== undefined && v < f.min) return false;
    if (f.max !== undefined && v > f.max) return false;
    if (f.sign === 'gains' && !(v > 0)) return false;
    if (f.sign === 'losses' && !(v < 0)) return false;
    return true;
  }
  if (spec.kind === 'date' && f.kind === 'date') {
    const v = spec.value(row);
    if (f.blank) return v === null;
    if (v === null) return false;
    const [from, to] = dateBounds(f, today);
    return v >= from && v <= to;
  }
  return true;
}

/** The rows every filter keeps, leaving out the one on column `except` (for its own value list). */
export function filterRows<R>(
  rows: readonly R[],
  columns: readonly ListColumn<R>[],
  filters: ColumnFilters,
  today: string,
  except?: string,
): R[] {
  const active = columns.filter((c) => c.id !== except && isFilterSet(filters[c.id]));
  if (active.length === 0) return [...rows];
  return rows.filter((r) =>
    active.every((c) => {
      const f = filters[c.id];
      return f === undefined || passes(c, f, r, today);
    }),
  );
}

/** The rows in `sort`'s order (first key, then the second; stable), or as given without one. */
export function sortRows<R>(
  rows: readonly R[],
  columns: readonly ListColumn<R>[],
  sort: readonly ListSort[],
): R[] {
  const keys = sort.flatMap((k) => {
    const by = columns.find((c) => c.id === k.col)?.sortValue;
    return by ? [{ by, dir: k.dir }] : [];
  });
  if (keys.length === 0) return [...rows];
  return rows
    .map((r, i) => ({ r, i, v: keys.map((k) => k.by(r)) }))
    .sort((a, b) => {
      for (const [k, key] of keys.entries()) {
        const d = compareValues(a.v[k] ?? null, b.v[k] ?? null, key.dir);
        if (d) return d;
      }
      return a.i - b.i;
    })
    .map((x) => x.r);
}

/** Filter, then sort, then the page (from 1): sorts and filters always see every row. */
export function viewRows<R>(
  rows: readonly R[],
  columns: readonly ListColumn<R>[],
  filters: ColumnFilters,
  sort: readonly ListSort[],
  today: string,
  page?: number,
  pageSize?: number,
): { shown: R[]; total: number } {
  const sorted = sortRows(filterRows(rows, columns, filters, today), columns, sort);
  if (!page || !pageSize) return { shown: sorted, total: sorted.length };
  const start = (page - 1) * pageSize;
  return { shown: sorted.slice(start, start + pageSize), total: sorted.length };
}

/** A value and how many rows have it. */
export interface ValueCount {
  value: string;
  count: number;
}

/**
 * The distinct values of column `col` over every row the other filters keep
 * (not just one page), most common first, then by value.
 */
export function distinctValues<R>(
  rows: readonly R[],
  columns: readonly ListColumn<R>[],
  filters: ColumnFilters,
  col: string,
  today: string,
): ValueCount[] {
  const column = columns.find((c) => c.id === col);
  const spec = column?.filter;
  if (!spec) return [];
  const counts = new Map<string, number>();
  for (const r of filterRows(rows, columns, filters, today, col)) {
    const raw = spec.value(r);
    const v = raw === null ? BLANK : String(raw);
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  const numeric = spec.kind === 'number';
  return [...counts]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) =>
      numeric
        ? Number(a.value) - Number(b.value)
        : b.count - a.count || a.value.localeCompare(b.value),
    );
}

/** A number filter switches from a range to ticked values at this many distinct values (brief §5). */
export const FEW_VALUES = 12;

// ---------------------------------------------------------------------------
// The page address: one parameter per filtered column, `<prefix>.<column id>`.

const SEP = '|';
const enc = (s: string) => encodeURIComponent(s);
const num = (s: string | undefined) => {
  if (s === undefined || s === '') return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
};
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A column filter as one address value: `v:a|b`, `n:1..5`, `n:+`, `n:-`, `nv:1|2`, `d:1M`, `d:from..to`. */
export function encodeFilter(f: ColumnFilter): string | null {
  if (!isFilterSet(f)) return null;
  if (f.kind === 'values') return `v:${f.values.map(enc).join(SEP)}`;
  if (f.kind === 'number') {
    if (f.values && f.values.length > 0) return `nv:${f.values.join(SEP)}`;
    if (f.sign) return `n:${f.sign === 'gains' ? '+' : '-'}`;
    return `n:${f.min ?? ''}..${f.max ?? ''}`;
  }
  if (f.blank) return 'd:none';
  if (f.preset) return `d:${f.preset}`;
  return `d:${f.from ?? ''}..${f.to ?? ''}`;
}

/** An address value back as a filter; anything malformed is dropped, not an error. */
export function decodeFilter(raw: string): ColumnFilter | null {
  const colon = raw.indexOf(':');
  if (colon < 0) return null;
  const tag = raw.slice(0, colon);
  const body = raw.slice(colon + 1);
  try {
    if (tag === 'v') {
      const values = body.split(SEP).map((s) => decodeURIComponent(s));
      return values.length > 0 ? { kind: 'values', values } : null;
    }
    if (tag === 'nv') {
      const values = body
        .split(SEP)
        .map((s) => num(s))
        .filter((n): n is number => n !== undefined);
      return values.length > 0 ? { kind: 'number', values } : null;
    }
    if (tag === 'n') {
      if (body === '+') return { kind: 'number', sign: 'gains' };
      if (body === '-') return { kind: 'number', sign: 'losses' };
      const [a, b] = body.split('..');
      const min = num(a);
      const max = num(b);
      if (min === undefined && max === undefined) return null;
      return {
        kind: 'number',
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
      };
    }
    if (tag === 'd') {
      if (body === 'none') return { kind: 'date', blank: true };
      if ((DATE_PRESETS as readonly string[]).includes(body))
        return { kind: 'date', preset: body as DatePreset };
      const [a, b] = body.split('..');
      const from = a && DAY.test(a) ? a : undefined;
      const to = b && DAY.test(b) ? b : undefined;
      if (!from && !to) return null;
      return { kind: 'date', ...(from ? { from } : {}), ...(to ? { to } : {}) };
    }
  } catch {
    return null;
  }
  return null;
}

/** The column filters in an address, under `<prefix>.`. */
export function filtersFromParams(
  params: { forEach: (fn: (value: string, key: string) => void) => void },
  prefix: string,
): Record<string, ColumnFilter> {
  const out: Record<string, ColumnFilter> = {};
  params.forEach((value, key) => {
    if (!key.startsWith(`${prefix}.`)) return;
    const f = decodeFilter(value);
    if (f) out[key.slice(prefix.length + 1)] = f;
  });
  return out;
}

/** Writes `filters` into `params` under `<prefix>.`, replacing what was there. */
export function filtersToParams(
  params: URLSearchParams,
  prefix: string,
  filters: ColumnFilters,
): URLSearchParams {
  for (const key of [...params.keys()]) if (key.startsWith(`${prefix}.`)) params.delete(key);
  for (const [id, f] of Object.entries(filters)) {
    const v = encodeFilter(f);
    if (v) params.set(`${prefix}.${id}`, v);
  }
  return params;
}

/** A day (YYYY-MM-DD) in time zone `timeZone`. */
export function dayIn(iso: string | Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(typeof iso === 'string' ? new Date(iso) : iso);
}
