'use client';

import type { ShareSummary } from '@tm/db';
import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { Badge } from '@tm/ui';
import Link from 'next/link';
import { useMemo } from 'react';
import { LayoutList } from '@/components/list/layout-list';
import { dayIn, type ListColumn } from '@/lib/list-table';
import { SHARE_KIND_LABELS, SHARE_STATUS_LABELS } from '@/lib/share-text';
import { AnswerCheckAll, AnswerCheckbox, type PendingShare } from './bulk-answer';

/** The two Sharing lists' ids for saved layouts (N597): each has its own set. */
export const SHARING_LISTS = { received: 'sharing.received', sent: 'sharing.sent' } as const;

const shareLabel = (s: ShareSummary) => `${s.sourceNumber} ${s.sourceName}`;

function shareColumns(
  box: 'received' | 'sent',
  answerable: PendingShare[],
  prefs: DisplayPreferences,
): ListColumn<ShareSummary>[] {
  const person = (s: ShareSummary) => (box === 'received' ? s.sender.label : s.recipient.label);
  const columns: ListColumn<ShareSummary>[] = [
    {
      id: 'item',
      label: 'Theory or strategy',
      sortValue: (s) => s.sourceNumber,
      filter: { kind: 'values', value: shareLabel },
      cell: (s) => (
        <>
          <Link href={`/sharing/${s.id}`} className="font-medium">
            <span className="font-mono">{s.sourceNumber}</span> {s.sourceName}
          </Link>
          {s.note && <p className="mt-0.5 text-xs text-ink-muted">“{s.note}”</p>}
        </>
      ),
    },
    {
      id: 'person',
      label: box === 'received' ? 'From' : 'To',
      sortValue: (s) => person(s).toLowerCase(),
      filter: { kind: 'values', value: person },
      cell: (s) => (
        <>
          {person(s)}
          {box === 'received' && s.sender.isAdmin && (
            <Badge tone="warn" icon={false} className="ml-2">
              Admin
            </Badge>
          )}
        </>
      ),
    },
    {
      id: 'kind',
      label: 'Kind',
      cellClassName: 'text-xs',
      sortValue: (s) => SHARE_KIND_LABELS[s.kind],
      filter: { kind: 'values', value: (s) => SHARE_KIND_LABELS[s.kind] },
      cell: (s) => SHARE_KIND_LABELS[s.kind],
    },
    {
      id: 'status',
      label: 'Status',
      sortValue: (s) => SHARE_STATUS_LABELS[s.status].label,
      filter: { kind: 'values', value: (s) => SHARE_STATUS_LABELS[s.status].label },
      cell: (s) => (
        <>
          <Badge tone={SHARE_STATUS_LABELS[s.status].tone}>
            {SHARE_STATUS_LABELS[s.status].label}
          </Badge>
          {s.result?.number && (
            <p className="mt-0.5 font-mono text-xs">
              Copy: <Link href={`/library/${s.result.number}`}>{s.result.number}</Link>
            </p>
          )}
        </>
      ),
    },
    {
      id: 'shared',
      label: `Shared (${prefs.timeZone})`,
      cellClassName: 'whitespace-nowrap text-content',
      sortValue: (s) => new Date(s.createdAt).getTime(),
      filter: { kind: 'date', value: (s) => dayIn(new Date(s.createdAt), prefs.timeZone) },
      cell: (s) => formatDateTime(s.createdAt, prefs),
    },
  ];
  if (box === 'sent') return columns;
  return [
    {
      id: 'select',
      label: 'Select',
      header: <AnswerCheckAll pending={answerable} />,
      cell: (s) =>
        s.status === 'pending' && <AnswerCheckbox share={{ id: s.id, label: shareLabel(s) }} />,
    },
    ...columns,
  ];
}

/**
 * "Shared with me" and "Shared by me" on the column table (list layouts
 * rollout, N597), newest first until a header sorts them; header filters live
 * in the address under `sh.`.
 */
export function SharingTable({
  box,
  items,
  answerable,
  prefs,
}: {
  box: 'received' | 'sent';
  items: ShareSummary[];
  answerable: PendingShare[];
  prefs: DisplayPreferences;
}) {
  const columns = useMemo(() => shareColumns(box, answerable, prefs), [box, answerable, prefs]);
  return (
    <LayoutList
      key={box}
      listId={SHARING_LISTS[box]}
      label={box === 'received' ? 'Shared with me' : 'Shared by me'}
      columns={columns}
      rows={items}
      rowKey={(s) => s.id}
      addressPrefix="sh"
      timeZone={prefs.timeZone}
    />
  );
}
