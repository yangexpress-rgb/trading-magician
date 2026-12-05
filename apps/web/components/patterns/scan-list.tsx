'use client';

import type { PatternScanRow } from '@tm/db';
import { Badge, type Tone } from '@tm/ui';
import Link from 'next/link';
import { useState } from 'react';
import { PAGE_SIZE, Pager } from '@/components/list/pager';
import { numberColumn, textColumn } from '@/components/list/columns';
import { LayoutList } from '@/components/list/layout-list';
import type { ListColumn } from '@/lib/list-table';

const STATUS: Record<PatternScanRow['status'], { label: string; tone: Tone }> = {
  queued: { label: 'Queued', tone: 'neutral' },
  running: { label: 'Running', tone: 'info' },
  done: { label: 'Done', tone: 'ok' },
  failed: { label: 'Failed', tone: 'danger' },
};

const n = (v: number | null) => (v === null ? '—' : v.toLocaleString('en-US'));
const utc = (d: Date | string) => new Date(d).toISOString().slice(0, 16).replace('T', ' ');

/** The scans list's columns, with its own saved layouts (N599). */
const SCAN_COLUMNS: ListColumn<PatternScanRow>[] = [
  textColumn<PatternScanRow>('scan', 'Scan', (s) => s.summary, {
    cell: (s) => (
      <Link href={`/research/patterns/scans/${s.id}`} className="text-accent hover:underline">
        {s.summary}
      </Link>
    ),
  }),
  textColumn<PatternScanRow>('status', 'Status', (s) => STATUS[s.status].label, {
    cell: (s) => <Badge tone={STATUS[s.status].tone}>{STATUS[s.status].label}</Badge>,
  }),
  numberColumn<PatternScanRow>('tested', 'Rules tested', (s) => s.candidatesTested, {
    cell: (s) => n(s.candidatesTested),
  }),
  numberColumn<PatternScanRow>('finalists', 'Finalists', (s) => s.finalists, {
    cell: (s) => n(s.finalists),
  }),
  numberColumn<PatternScanRow>('verified', 'Verified', (s) => s.verified, {
    cell: (s) => n(s.verified),
  }),
  {
    id: 'queued',
    label: 'Queued',
    sortValue: (s) => new Date(s.createdAt).getTime(),
    filter: { kind: 'date', value: (s) => utc(s.createdAt).slice(0, 10) },
    cell: (s) => `${utc(s.createdAt)} UTC`,
  },
];

/** Scans, newest first (brief §6): what was asked, and how many rules were tried. */
export function ScanList({ scans }: { scans: PatternScanRow[] }) {
  const [page, setPage] = useState(1);
  if (scans.length === 0) return <p className="text-sm text-ink-muted">No scans yet.</p>;
  return (
    <LayoutList
      listId="research.pattern-scans"
      page={page}
      pageSize={PAGE_SIZE}
      footer={(total) => <Pager page={page} total={total} noun="scans" onPage={setPage} />}
      label="Pattern scans"
      columns={SCAN_COLUMNS}
      rows={scans}
      rowKey={(s) => s.id}
      timeZone="UTC"
    />
  );
}
