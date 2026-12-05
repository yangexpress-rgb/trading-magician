'use client';

import { hitRateWords, type PatternWindowStats } from '@tm/domain';
import { useMemo, useState } from 'react';
import { dayColumn, numberColumn, textColumn } from '@/components/list/columns';
import { LayoutList } from '@/components/list/layout-list';
import { Pager } from '@/components/list/pager';
import { Signed } from '@/components/signed';
import type { ListColumn } from '@/lib/list-table';

/** A pattern page's two lists, each with its own saved layouts (N599). */

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
const signed = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(1)}%`;
const pValue = (p: number | null) => (p === null ? '—' : p < 0.0001 ? '< 0.0001' : p.toFixed(4));

export type WindowRow = { key: string; label: string; s: PatternWindowStats };

const lift = (r: WindowRow) => (r.s.n ? r.s.lift : null);
const lower = (r: WindowRow) => (r.s.n ? r.s.wilsonLower : null);

const WINDOW_COLUMNS: ListColumn<WindowRow>[] = [
  textColumn<WindowRow>('window', 'Window', (r) => r.label),
  numberColumn<WindowRow>('hitRate', 'Hit rate', (r) => (r.s.n ? r.s.rate : null), {
    cell: (r) => hitRateWords(r.s),
  }),
  numberColumn<WindowRow>('baseRate', 'Base rate', (r) => r.s.baseRate, {
    cell: (r) => pct(r.s.baseRate),
  }),
  numberColumn<WindowRow>('lift', 'Lift', lift, {
    cell: (r) => (r.s.n ? `${r.s.lift.toFixed(2)}×` : '—'),
  }),
  numberColumn<WindowRow>('lower', '95% lower bound', lower, {
    cell: (r) => (r.s.n ? pct(r.s.wilsonLower) : '—'),
  }),
  numberColumn<WindowRow>('pValue', 'p-value', (r) => r.s.pValue, {
    cell: (r) => pValue(r.s.pValue),
  }),
];

export function PatternWindowsTable({ rows }: { rows: WindowRow[] }) {
  return (
    <LayoutList
      listId="research.pattern-windows"
      label="Pattern statistics by window"
      columns={WINDOW_COLUMNS}
      rows={rows}
      rowKey={(r) => r.key}
    />
  );
}

export type OccurrenceRow = {
  instrumentId: string;
  asOf: string;
  symbol: string;
  window: string;
  hit: boolean;
  maxRunup: number;
  maxDrawdown: number;
  forwardReturn: number;
};

const OCCURRENCE_PAGE = 200;

const pctColumn = (id: string, label: string, v: (o: OccurrenceRow) => number) =>
  numberColumn<OccurrenceRow>(id, label, (o) => v(o) * 100, {
    cell: (o) => <Signed value={v(o)}>{signed(v(o))}</Signed>,
  });

/**
 * Every occurrence, newest first, 200 to a page (it showed only the latest
 * 200 before N599): sorting and filters cover them all.
 */
export function PatternOccurrencesTable({
  rows,
  horizon,
}: {
  rows: OccurrenceRow[];
  horizon: number;
}) {
  const [page, setPage] = useState(1);
  const columns = useMemo<ListColumn<OccurrenceRow>[]>(
    () => [
      dayColumn<OccurrenceRow>('day', 'Day', (o) => o.asOf),
      textColumn<OccurrenceRow>('symbol', 'Symbol', (o) => o.symbol),
      textColumn<OccurrenceRow>('window', 'Window', (o) => o.window),
      textColumn<OccurrenceRow>('hit', 'Hit', (o) => (o.hit ? 'Yes' : 'No')),
      pctColumn('runup', 'Best run-up', (o) => o.maxRunup),
      pctColumn('drawdown', 'Worst drawdown', (o) => o.maxDrawdown),
      pctColumn('return', `Return at ${horizon}d`, (o) => o.forwardReturn),
    ],
    [horizon],
  );
  return (
    <LayoutList
      listId="research.pattern-occurrences"
      label="Pattern occurrences"
      columns={columns}
      rows={rows}
      rowKey={(o) => `${o.instrumentId}-${o.asOf}`}
      page={page}
      pageSize={OCCURRENCE_PAGE}
      footer={(total) => (
        <Pager
          page={page}
          total={total}
          size={OCCURRENCE_PAGE}
          noun="occurrences"
          onPage={setPage}
        />
      )}
    />
  );
}
