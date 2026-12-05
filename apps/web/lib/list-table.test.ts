import { describe, expect, it } from 'vitest';
import {
  decodeFilter,
  distinctValues,
  encodeFilter,
  filtersFromParams,
  filtersToParams,
  nextListSort,
  parseListSort,
  viewRows,
  type ColumnFilter,
  type ListColumn,
} from './list-table';

type Row = { id: number; reason: string | null; net: number | null; day: string | null };

const columns: ListColumn<Row>[] = [
  { id: 'id', label: 'Id', cell: (r) => r.id, sortValue: (r) => r.id },
  {
    id: 'reason',
    label: 'Reason',
    cell: (r) => r.reason,
    sortValue: (r) => r.reason,
    filter: { kind: 'values', value: (r) => r.reason },
  },
  {
    id: 'net',
    label: 'Net P/L',
    numeric: true,
    cell: (r) => r.net,
    sortValue: (r) => r.net,
    filter: { kind: 'number', value: (r) => r.net, pnl: true },
  },
  {
    id: 'day',
    label: 'Exit date',
    cell: (r) => r.day,
    sortValue: (r) => r.day,
    filter: { kind: 'date', value: (r) => r.day },
  },
];

// 171 rows: the best net sits on the last page, as on staging's Cycles.
const rows: Row[] = Array.from({ length: 171 }, (_, i) => ({
  id: i + 1,
  reason: i % 3 === 0 ? 'Take profit' : i % 3 === 1 ? 'Stop loss' : null,
  net: i === 170 ? 1811.35 : i - 85,
  day: i < 160 ? `2026-11-${String((i % 28) + 1).padStart(2, '0')}` : null,
}));

describe('the column-described table pipeline (brief v0.2 §3)', () => {
  it('sorts every row before cutting pages, by column id', () => {
    const page1 = viewRows(rows, columns, {}, { col: 'net', dir: 'desc' }, '2026-12-05', 1, 50);
    expect(page1.total).toBe(171);
    expect(page1.shown[0]!.net).toBe(1811.35);
    const page2 = viewRows(rows, columns, {}, { col: 'net', dir: 'desc' }, '2026-12-05', 2, 50);
    expect(page2.shown[0]!.net).toBeLessThan(page1.shown[49]!.net!);
  });

  it('filters across every page and combines columns with AND', () => {
    const f = { reason: { kind: 'values', values: ['Take profit'] } } as const;
    const all = viewRows(rows, columns, f, null, '2026-12-05');
    expect(all.total).toBe(57);
    const gains = viewRows(
      rows,
      columns,
      { ...f, net: { kind: 'number', sign: 'gains' } },
      null,
      '2026-12-05',
    );
    expect(gains.shown.every((r) => r.reason === 'Take profit' && r.net! > 0)).toBe(true);
  });

  it('lists a column’s values over the whole set, ignoring its own filter', () => {
    const f = { reason: { kind: 'values', values: ['Stop loss'] } } as const;
    const values = distinctValues(rows, columns, f, 'reason', '2026-12-05');
    expect(values.map((v) => v.value).sort()).toEqual(['', 'Stop loss', 'Take profit']);
    expect(values.find((v) => v.value === 'Take profit')!.count).toBe(57);
  });

  it('keeps a date range by calendar day, and presets count back from today', () => {
    const r = viewRows(
      rows,
      columns,
      { day: { kind: 'date', from: '2026-11-27', to: '2026-11-28' } },
      null,
      '2026-12-05',
    );
    expect(r.shown.every((x) => x.day === '2026-11-27' || x.day === '2026-11-28')).toBe(true);
    const week = viewRows(
      rows,
      columns,
      { day: { kind: 'date', preset: '1W' } },
      null,
      '2026-11-28',
    );
    expect(week.shown.every((x) => x.day! >= '2026-11-22')).toBe(true);
  });

  it('cycles a header low to high, high to low, then back', () => {
    expect(nextListSort(null, 'net')).toEqual({ col: 'net', dir: 'asc' });
    expect(nextListSort({ col: 'net', dir: 'asc' }, 'net')).toEqual({ col: 'net', dir: 'desc' });
    expect(nextListSort({ col: 'net', dir: 'desc' }, 'net')).toBeNull();
    expect(parseListSort('{"col":"net","dir":"desc"}')).toEqual({ col: 'net', dir: 'desc' });
    expect(parseListSort('{"col":3,"dir":"desc"}')).toBeNull();
  });

  it('round-trips filters through the page address', () => {
    const filters: Record<string, ColumnFilter> = {
      reason: { kind: 'values', values: ['Take profit', 'a|b', ''] },
      net: { kind: 'number', min: -5, max: 10 },
      ret: { kind: 'number', sign: 'losses' },
      ver: { kind: 'number', values: [1, 2] },
      day: { kind: 'date', preset: '1M' },
      opened: { kind: 'date', from: '2026-11-01' },
    };
    const params = filtersToParams(new URLSearchParams('x=1&cy.old=v:z'), 'cy', filters);
    expect(params.get('x')).toBe('1');
    expect(params.has('cy.old')).toBe(false);
    const back = filtersFromParams(new URLSearchParams(params.toString()), 'cy');
    expect(back).toEqual(filters);
    expect(decodeFilter('n:')).toBeNull();
    expect(decodeFilter('d:nonsense')).toBeNull();
    expect(encodeFilter({ kind: 'values', values: [] })).toBeNull();
  });
});
