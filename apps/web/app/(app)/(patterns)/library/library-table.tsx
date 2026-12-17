'use client';

import { Badge } from '@tm/ui';
import Link from 'next/link';
import { useMemo } from 'react';
import { LayoutList } from '@/components/list/layout-list';
import { ShareCheckAll, ShareCheckbox } from '@/components/sharing/share-selection';
import type { ListColumn } from '@/lib/list-table';

/** The Theory Library list's id for saved layouts (N597). */
export const THEORY_LIBRARY_LIST = 'library.theories';

/** One theory as the list shows it; the page works out the text (convention tables). */
export type TheoryRow = {
  id: string;
  number: string;
  sequenceNo: number;
  name: string;
  shortDescription: string;
  asset: string;
  timeframe: string;
  category: string;
  maturity: string;
  maturityRank: number;
  built: boolean;
  builtLabel: string;
  retired: boolean;
};

type ShareItem = { source: { kind: 'library'; number: string }; label: string };

// Retired records can't be shared (ADR 0056).
const shareItem = (e: TheoryRow): ShareItem | null =>
  e.retired
    ? null
    : { source: { kind: 'library', number: e.number }, label: `${e.number} ${e.name}` };

function theoryColumns(rows: TheoryRow[]): ListColumn<TheoryRow>[] {
  const shareable = rows.map(shareItem).filter((i): i is ShareItem => i !== null);
  return [
    {
      id: 'select',
      label: 'Select',
      header: <ShareCheckAll items={shareable} noun="theories" />,
      cell: (e) => {
        const item = shareItem(e);
        return item && <ShareCheckbox item={item} />;
      },
    },
    {
      id: 'number',
      label: 'Number',
      cellClassName: 'whitespace-nowrap font-mono font-semibold',
      sortValue: (e) => e.sequenceNo,
      filter: { kind: 'values', value: (e) => e.number },
      cell: (e) => <Link href={`/library/${e.number}`}>{e.number}</Link>,
    },
    {
      id: 'name',
      label: 'Name',
      sortValue: (e) => e.name.toLowerCase(),
      filter: { kind: 'values', value: (e) => e.name },
      cell: (e) => (
        <>
          <Link href={`/library/${e.number}`} className="font-medium">
            {e.name}
          </Link>
          <p className="mt-0.5 max-w-prose text-xs text-ink-muted">{e.shortDescription}</p>
        </>
      ),
    },
    {
      id: 'asset',
      label: 'Asset class',
      cellClassName: 'whitespace-nowrap',
      sortValue: (e) => e.asset.toLowerCase(),
      filter: { kind: 'values', value: (e) => e.asset },
      cell: (e) => e.asset,
    },
    {
      id: 'timeframe',
      label: 'Timeframe',
      cellClassName: 'whitespace-nowrap',
      sortValue: (e) => e.timeframe.toLowerCase(),
      filter: { kind: 'values', value: (e) => e.timeframe },
      cell: (e) => e.timeframe,
    },
    {
      id: 'category',
      label: 'Category',
      cellClassName: 'whitespace-nowrap',
      sortValue: (e) => e.category.toLowerCase(),
      filter: { kind: 'values', value: (e) => e.category },
      cell: (e) => e.category,
    },
    {
      id: 'maturity',
      label: 'Maturity',
      cellClassName: 'whitespace-nowrap',
      sortValue: (e) => e.maturityRank,
      filter: { kind: 'values', value: (e) => e.maturity },
      cell: (e) => e.maturity,
    },
    {
      id: 'built',
      label: 'Built',
      sortValue: (e) => e.builtLabel,
      filter: { kind: 'values', value: (e) => e.builtLabel },
      cell: (e) => <Badge tone={e.built ? 'ok' : 'neutral'}>{e.builtLabel}</Badge>,
    },
    {
      id: 'status',
      label: 'Status',
      sortValue: (e) => (e.retired ? 'Retired' : 'Registered'),
      filter: { kind: 'values', value: (e) => (e.retired ? 'Retired' : 'Registered') },
      cell: (e) =>
        e.retired ? (
          <Badge tone="warn">Retired</Badge>
        ) : (
          <span className="text-ink-muted">Registered</span>
        ),
    },
  ];
}

/**
 * The Theory Library list on the column table (list layouts rollout, N597):
 * layouts, widths, header sort and header filters (in the address under `tl.`)
 * over every theory the filter bar keeps.
 */
export function LibraryTable({ rows }: { rows: TheoryRow[] }) {
  const columns = useMemo(() => theoryColumns(rows), [rows]);
  return (
    <LayoutList
      listId={THEORY_LIBRARY_LIST}
      label="Theory Library entries"
      columns={columns}
      rows={rows}
      rowKey={(e) => e.id}
      addressPrefix="tl"
    />
  );
}
