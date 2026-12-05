import type { ReactNode } from 'react';
import { Signed } from '@/components/signed';
import { formatMoney, formatSignedMoney } from '@/lib/backtest-text';
import type { ListColumn } from '@/lib/list-table';

/**
 * Column makers for the common kinds (list layouts rollout, N598): text that
 * sorts and filters by its words, a number with a range filter, money (signed
 * P/L or plain), and a calendar day. Each takes the column's own extras last.
 */

type Extra<R> = Partial<ListColumn<R>>;

const num = (v: string | number | null | undefined): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Words: sorts A to Z (case ignored), filters by value. */
export function textColumn<R>(
  id: string,
  label: string,
  value: (row: R) => string | null,
  extra: Extra<R> = {},
): ListColumn<R> {
  return {
    id,
    label,
    sortValue: (r) => value(r)?.toLowerCase() ?? null,
    filter: { kind: 'values', value },
    cell: (r) => value(r) ?? '—',
    ...extra,
  };
}

/** A count or other plain number: sorts by size, filters by range. */
export function numberColumn<R>(
  id: string,
  label: string,
  value: (row: R) => string | number | null,
  extra: Extra<R> = {},
): ListColumn<R> {
  return {
    id,
    label,
    numeric: true,
    sortValue: (r) => num(value(r)),
    filter: { kind: 'number', value: (r) => num(value(r)) },
    cell: (r) => {
      const v = value(r);
      return v === null || v === '' ? '—' : String(v);
    },
    ...extra,
  };
}

/** Money: a profit or loss when `pnl` (signed, coloured, Gains/Losses filter), else plain. */
export function moneyColumn<R>(
  id: string,
  label: string,
  value: (row: R) => string | number | null,
  { pnl = false, ...extra }: Extra<R> & { pnl?: boolean } = {},
): ListColumn<R> {
  return {
    id,
    label,
    numeric: true,
    sortValue: (r) => num(value(r)),
    filter: { kind: 'number', value: (r) => num(value(r)), pnl },
    cell: (r): ReactNode => {
      const v = value(r);
      if (v === null || v === '') return '—';
      return pnl ? <Signed value={v}>{formatSignedMoney(v)}</Signed> : formatMoney(v);
    },
    ...extra,
  };
}

/** A calendar day (YYYY-MM-DD, or a time turned into the viewer's day by `day`). */
export function dayColumn<R>(
  id: string,
  label: string,
  day: (row: R) => string | null,
  extra: Extra<R> & { blankLabel?: string } = {},
): ListColumn<R> {
  const { blankLabel, ...rest } = extra;
  return {
    id,
    label,
    cellClassName: 'whitespace-nowrap',
    sortValue: day,
    filter: { kind: 'date', value: day, ...(blankLabel ? { blankLabel } : {}) },
    cell: (r) => day(r) ?? '—',
    ...rest,
  };
}
