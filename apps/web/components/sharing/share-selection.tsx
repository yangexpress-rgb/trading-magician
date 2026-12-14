'use client';

import type { ShareSourceDto } from '@tm/contracts';
import { Button } from '@tm/ui';
import { createContext, type ReactNode, useContext, useMemo, useState } from 'react';
import { ShareDialog, type ShareItem } from './share-button';

const keyOf = (s: ShareSourceDto) =>
  s.kind === 'library' ? `library:${s.number}` : `lab:${s.strategyId}`;

/** A Lab strategy in the selection, for the bulk Archive and Restore (N727). */
export interface SelectedStrategy {
  id: string;
  labNumber: string | null;
  name: string;
  running: boolean;
  archived: boolean;
}

/**
 * A picked row. `shareable: false` rows (unnumbered strategies) are picked for
 * the list's other bulk actions only; `strategy` carries what those need.
 */
export type SelectItem = ShareItem & { shareable?: boolean; strategy?: SelectedStrategy };

interface Selection {
  selected: Map<string, SelectItem>;
  set: (items: SelectItem[], on: boolean) => void;
}

const SelectionContext = createContext<Selection | null>(null);

/** The picked rows, for a list's own bulk actions beside Share selected (N727). */
export function useSelection(): Selection {
  const ctx = useContext(SelectionContext);
  if (!ctx) throw new Error('Share selection controls must sit inside <ShareSelection>');
  return ctx;
}

/**
 * Lets a list pick several Library records or strategies and share them in one
 * send (ADR 0056, N125). Wrap the list; put a <ShareSelectedBar> above it and
 * a <ShareCheckbox> on each row that can be shared.
 */
export function ShareSelection({ children }: { children: ReactNode }) {
  const [selected, setSelected] = useState<Map<string, SelectItem>>(() => new Map());
  const value = useMemo<Selection>(
    () => ({
      selected,
      set: (items, on) =>
        setSelected((prev) => {
          const next = new Map(prev);
          for (const item of items) {
            const k = keyOf(item.source);
            if (!on) next.delete(k);
            else next.set(k, item);
          }
          return next;
        }),
    }),
    [selected],
  );
  return <SelectionContext.Provider value={value}>{children}</SelectionContext.Provider>;
}

/** "Share selected (3)" and Clear, with the share dialog for the picked items. */
export function ShareSelectedBar({
  isAdmin = false,
  noun,
  hint,
  children,
}: {
  isAdmin?: boolean;
  /** "strategies" or "theories". */
  noun: string;
  /** The line shown while nothing is picked. */
  hint?: string;
  /** The list's other bulk actions, after Share selected (N727). */
  children?: ReactNode;
}) {
  const { selected, set } = useSelection();
  const [sending, setSending] = useState<ShareItem[] | null>(null);
  const all = [...selected.values()];
  const shareable = all.filter((i) => i.shareable !== false);
  const count = shareable.length;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant={count > 0 ? 'primary' : 'secondary'}
        disabled={count === 0}
        onClick={() => setSending(shareable)}
      >
        {count > 0 ? `Share selected (${count})` : 'Share selected'}
      </Button>
      {children}
      {all.length > 0 ? (
        <Button size="sm" variant="ghost" onClick={() => set(all, false)}>
          Clear selection
        </Button>
      ) : (
        <span className="text-xs text-ink-muted">
          {hint ?? `Tick ${noun} to share several at once.`}
        </span>
      )}
      <ShareDialog
        open={sending !== null}
        onClose={() => setSending(null)}
        items={sending ?? []}
        isAdmin={isAdmin}
        onSent={() => set(sending ?? [], false)}
      />
    </div>
  );
}

/** A row's tick box. */
export function ShareCheckbox({ item }: { item: SelectItem }) {
  const { selected, set } = useSelection();
  const checked = selected.has(keyOf(item.source));
  return (
    <input
      type="checkbox"
      aria-label={item.strategy ? `Select ${item.label}` : `Select ${item.label} to share`}
      checked={checked}
      onChange={(e) => set([item], e.target.checked)}
      className="h-4 w-4"
    />
  );
}

/**
 * The header tick box: every row given. The Strategy Lab gives every row its
 * filters keep, on every page (N727); the Library its shareable rows.
 */
export function ShareCheckAll({
  items,
  noun,
  scope = 'on this page',
}: {
  items: SelectItem[];
  noun: string;
  /** How the label names the rows, e.g. "that match the filters". */
  scope?: string;
}) {
  const { selected, set } = useSelection();
  if (items.length === 0) return null;
  const all = items.every((i) => selected.has(keyOf(i.source)));
  return (
    <input
      type="checkbox"
      aria-label={all ? `Clear the ${noun} ${scope}` : `Select the ${noun} ${scope}`}
      checked={all}
      onChange={(e) => set(items, e.target.checked)}
      className="h-4 w-4"
    />
  );
}
