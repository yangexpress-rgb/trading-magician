'use client';

import type { ProcessRunView } from '@tm/db';
import { formatDateTime, type DisplayPreferences } from '@tm/domain';
import { useMemo } from 'react';
import { dayColumn, numberColumn, textColumn } from '@/components/list/columns';
import { LayoutList } from '@/components/list/layout-list';
import type { ListColumn } from '@/lib/list-table';

type Move = ProcessRunView['moves'][number];

/** A NYSE day (YYYY-MM-DD) as the user's locale writes it. */
const dayWords = (day: string, prefs: DisplayPreferences) =>
  formatDateTime(`${day}T12:00:00Z`, { ...prefs, timeZone: 'UTC' }, { dateStyle: 'medium' });

/**
 * A run's process moves, newest first, with its own saved layouts (list
 * layouts rollout, N598).
 */
export function ProcessMovesTable({
  moves,
  units,
  prefs,
}: {
  moves: readonly Move[];
  units: number;
  prefs: DisplayPreferences;
}) {
  const columns = useMemo<ListColumn<Move>[]>(
    () => [
      dayColumn<Move>('day', 'Day', (m) => m.decidedOn, {
        cell: (m) => dayWords(m.decidedOn, prefs),
      }),
      ...(units > 1 ? [numberColumn<Move>('unit', 'Unit', (m) => m.unit)] : []),
      textColumn<Move>('what', 'What happened', (m) => m.words),
    ],
    [units, prefs],
  );
  const rows = useMemo(() => [...moves].reverse(), [moves]);
  return (
    <LayoutList
      listId="strategy.process-moves"
      label="Process moves"
      columns={columns}
      rows={rows}
      rowKey={(m) => String(m.seq)}
      timeZone={prefs.timeZone}
    />
  );
}
