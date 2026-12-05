'use client';

import { Button, buttonClasses, cx } from '@tm/ui';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  anyShown,
  MAX_LAYOUTS,
  moveColumn,
  resolveLayout,
  sameLayout,
  shownLayout,
  SYSTEM_LAYOUT,
  type LayoutColumn,
  type SavedLayout,
} from '@/lib/list-layout';
import { clampWidth, type ListColumn } from '@/lib/list-table';
import type { ShownLayout } from './data-table';
import {
  createLayout,
  deleteLayout,
  loadLayouts,
  renameLayout,
  saveLayout,
  setDefaultLayout,
  type LayoutResult,
} from './layout-actions';

const PANEL_WIDTH = 300;
const SYSTEM = '';

/**
 * A list's saved layouts (N590, brief v0.2 §4): the list opens in the
 * person's default (System default without one). Ticks, order and dragged
 * widths change the list at once; Save keeps them in the layout.
 */
export function useListLayout<R>(
  listId: string | undefined,
  columns: readonly ListColumn<R>[],
): {
  layout: ShownLayout | undefined;
  onWidth: ((id: string, width: number) => void) | undefined;
  toolbar: ReactNode;
} {
  const [saved, setSaved] = useState<SavedLayout[] | null>(null);
  const [currentId, setCurrentId] = useState<string>(SYSTEM);
  const [working, setWorking] = useState<LayoutColumn[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!listId) return;
    let live = true;
    void loadLayouts(listId).then((r) => {
      if (!live) return;
      if (!r.ok) {
        setError(r.message);
        setSaved([]);
        return;
      }
      setSaved(r.layouts);
      const def = r.layouts.find((l) => l.isDefault);
      if (def) {
        setCurrentId(def.id);
        setWorking(null);
      }
    });
    return () => {
      live = false;
    };
  }, [listId]);

  const current = saved?.find((l) => l.id === currentId);
  const base = useMemo(() => resolveLayout(columns, current?.columns), [columns, current]);
  const layout = working ?? base;
  const changed = !sameLayout(layout, base);

  const apply = async (
    call: Promise<LayoutResult>,
    then?: (r: LayoutResult & { ok: true }) => void,
  ) => {
    setBusy(true);
    setError(null);
    try {
      const r = await call;
      if (!r.ok) {
        setError(r.message);
        return false;
      }
      setSaved(r.layouts);
      then?.(r);
      return true;
    } catch {
      setError('That did not save. Try again.');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const onWidth = useCallback(
    (id: string, width: number) =>
      setWorking((now) =>
        (now ?? base).map((c) => (c.id === id ? { ...c, width: clampWidth(width) } : c)),
      ),
    [base],
  );

  const id = listId ?? '';
  const controls = {
    saved,
    current,
    layout,
    changed,
    error,
    busy,
    pick: (id: string) => {
      setCurrentId(id);
      setWorking(null);
      setError(null);
    },
    change: (next: LayoutColumn[]) => setWorking(next),
    revert: () => setWorking(null),
    save: () =>
      current
        ? apply(saveLayout({ listId: id, id: current.id, columns: layout }), () => setWorking(null))
        : Promise.resolve(false),
    saveAs: (name: string, isDefault: boolean) =>
      apply(createLayout({ listId: id, name, columns: layout, isDefault }), (r) => {
        if (r.savedId) setCurrentId(r.savedId);
        setWorking(null);
      }),
    rename: (name: string) =>
      current ? apply(renameLayout({ listId: id, id: current.id, name })) : Promise.resolve(false),
    remove: () =>
      current
        ? apply(deleteLayout({ listId: id, id: current.id }), (r) => {
            const def = r.layouts.find((l) => l.isDefault);
            setCurrentId(def?.id ?? SYSTEM);
            setWorking(null);
          })
        : Promise.resolve(false),
    makeDefault: () => apply(setDefaultLayout({ listId: id, id: current?.id ?? null })),
  };

  const shown: ShownLayout = useMemo(() => shownLayout(layout), [layout]);
  if (!listId) return { layout: undefined, onWidth: undefined, toolbar: null };
  return {
    /** What the table draws; System default until the saved layouts arrive. */
    layout: shown,
    onWidth,
    toolbar: <LayoutControl columns={columns} controls={controls} />,
  };
}

type Controls = {
  saved: SavedLayout[] | null;
  current: SavedLayout | undefined;
  layout: LayoutColumn[];
  changed: boolean;
  error: string | null;
  busy: boolean;
  pick: (id: string) => void;
  change: (next: LayoutColumn[]) => void;
  revert: () => void;
  save: () => Promise<boolean>;
  saveAs: (name: string, isDefault: boolean) => Promise<boolean>;
  rename: (name: string) => Promise<boolean>;
  remove: () => Promise<boolean>;
  makeDefault: () => Promise<boolean>;
};

/** The picker with the current layout's name, and the Layout button that opens the panel. */
function LayoutControl<R>({
  columns,
  controls: k,
}: {
  columns: readonly ListColumn<R>[];
  controls: Controls;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const systemIsDefault = !k.saved?.some((l) => l.isDefault);
  return (
    <div className="flex items-center gap-2">
      <button
        ref={button}
        type="button"
        className={buttonClasses('secondary', 'sm')}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((o) => !o)}
      >
        Layout
      </button>
      <select
        aria-label="Layout"
        className="h-8 rounded-md border border-line bg-surface px-2 text-sm text-ink"
        value={k.current?.id ?? SYSTEM}
        disabled={k.saved === null}
        onChange={(e) => k.pick(e.target.value)}
      >
        <option value={SYSTEM}>
          {SYSTEM_LAYOUT}
          {systemIsDefault ? ' (default)' : ''}
        </option>
        {(k.saved ?? []).map((l) => (
          <option key={l.id} value={l.id}>
            {l.name}
            {l.isDefault ? ' (default)' : ''}
          </option>
        ))}
      </select>
      {k.changed && <span className="text-xs text-ink-muted">Changed, not saved</span>}
      {open && (
        <LayoutPanel
          columns={columns}
          controls={k}
          anchor={button.current}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

/**
 * The Layout panel (brief §4): every column with a tick to show it and a
 * handle to drag it (or Move left / Move right), then Save, Save as new,
 * Rename, Delete and Make default. Not modal: the list behind changes as
 * you go.
 */
function LayoutPanel<R>({
  columns,
  controls: k,
  anchor,
  onClose,
}: {
  columns: readonly ListColumn<R>[];
  controls: Controls;
  anchor: HTMLElement | null;
  onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    maxHeight: number;
  } | null>(null);
  const [naming, setNaming] = useState<'new' | 'rename' | null>(null);
  const [name, setName] = useState('');
  const [asDefault, setAsDefault] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const labels = useMemo(() => new Map(columns.map((c) => [c.id, c.label])), [columns]);

  const place = useCallback(() => {
    const r = anchor?.getBoundingClientRect();
    if (!r) return;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - PANEL_WIDTH - 8));
    const below = window.innerHeight - r.bottom - 12;
    // Opens downwards, or upwards when the button sits low and there is more room above.
    setPos(
      below >= 320 || below >= r.top - 12
        ? { top: r.bottom + 4, left, maxHeight: below }
        : { bottom: window.innerHeight - r.top + 4, left, maxHeight: r.top - 12 },
    );
  }, [anchor]);
  useLayoutEffect(place, [place]);

  useEffect(() => {
    const down = (e: PointerEvent) => {
      const target = e.target as Node;
      if (panel.current?.contains(target) || anchor?.contains(target)) return;
      onClose();
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const t = setTimeout(() => document.addEventListener('pointerdown', down), 0);
    document.addEventListener('keydown', key);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      clearTimeout(t);
      document.removeEventListener('pointerdown', down);
      document.removeEventListener('keydown', key);
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [onClose, anchor, place]);

  const layout = k.layout;
  const canSave = anyShown(layout);
  const full = (k.saved?.length ?? 0) >= MAX_LAYOUTS;
  const isDefault = k.current ? k.current.isDefault : !k.saved?.some((l) => l.isDefault);

  const submitName = async () => {
    const ok =
      naming === 'new'
        ? await k.saveAs(name, asDefault)
        : naming === 'rename' && (await k.rename(name));
    if (ok) {
      setNaming(null);
      setName('');
      setAsDefault(false);
    }
  };

  if (!pos) return null;
  return createPortal(
    <div
      ref={panel}
      role="dialog"
      aria-label="Layout"
      style={{ ...pos, width: PANEL_WIDTH }}
      className="fixed z-40 overflow-y-auto rounded-md border border-line bg-surface p-3 text-sm text-ink shadow-lg"
    >
      <p className="mb-2 text-xs font-semibold text-ink-muted">
        {k.current?.name ?? SYSTEM_LAYOUT}
        {isDefault ? ' · default' : ''}
      </p>
      <ul aria-label="Columns" className="space-y-0.5">
        {layout.map((c, i) => {
          const label = labels.get(c.id) ?? c.id;
          return (
            <li
              key={c.id}
              draggable
              onDragStart={(e) => {
                setDragFrom(i);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', c.id);
              }}
              onDragOver={(e) => {
                if (dragFrom === null) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (dragFrom !== null) k.change(moveColumn(layout, dragFrom, i));
                setDragFrom(null);
              }}
              onDragEnd={() => setDragFrom(null)}
              className={cx(
                'flex items-center gap-2 rounded px-1 py-0.5 hover:bg-surface-2',
                dragFrom === i && 'opacity-50',
              )}
            >
              <span
                aria-hidden
                title="Drag to move"
                className="cursor-grab select-none text-ink-muted"
              >
                ⋮⋮
              </span>
              <label className="flex min-w-0 flex-1 items-center gap-2">
                <input
                  type="checkbox"
                  checked={c.visible}
                  onChange={(e) =>
                    k.change(
                      layout.map((x) => (x.id === c.id ? { ...x, visible: e.target.checked } : x)),
                    )
                  }
                />
                <span className="truncate">{label}</span>
              </label>
              <button
                type="button"
                aria-label={`Move ${label} left`}
                disabled={i === 0}
                className="rounded px-1 text-ink-muted hover:text-ink disabled:opacity-30"
                onClick={() => k.change(moveColumn(layout, i, i - 1))}
              >
                ↑
              </button>
              <button
                type="button"
                aria-label={`Move ${label} right`}
                disabled={i === layout.length - 1}
                className="rounded px-1 text-ink-muted hover:text-ink disabled:opacity-30"
                onClick={() => k.change(moveColumn(layout, i, i + 1))}
              >
                ↓
              </button>
            </li>
          );
        })}
      </ul>

      {!canSave && (
        <p role="alert" className="mt-2 text-xs text-danger">
          Tick at least one column. A layout with no column shown can&apos;t be saved.
        </p>
      )}
      {k.error && (
        <p role="alert" className="mt-2 text-xs text-danger">
          {k.error}
        </p>
      )}

      {naming ? (
        <form
          className="mt-3 space-y-2 border-t border-line pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submitName();
          }}
        >
          <label className="block text-xs text-ink-muted">
            {naming === 'new' ? 'Name of the new layout' : 'New name'}
            <input
              autoFocus
              value={name}
              maxLength={40}
              onChange={(e) => setName(e.target.value)}
              className="mt-1 block w-full rounded-md border border-line bg-surface px-2 py-1 text-sm text-ink"
            />
          </label>
          {naming === 'new' && (
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={asDefault}
                onChange={(e) => setAsDefault(e.target.checked)}
              />
              Make it the default for this list
            </label>
          )}
          <div className="flex gap-2">
            <Button
              type="submit"
              size="sm"
              variant="primary"
              disabled={k.busy || !name.trim() || (naming === 'new' && !canSave)}
            >
              {naming === 'new' ? 'Save layout' : 'Rename'}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setNaming(null)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : confirmDelete && k.current ? (
        <div className="mt-3 space-y-2 border-t border-line pt-3">
          <p>
            Delete “{k.current.name}”?
            {k.current.isDefault ? ' The list goes back to System default.' : ''}
          </p>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="danger"
              disabled={k.busy}
              onClick={async () => {
                if (await k.remove()) setConfirmDelete(false);
              }}
            >
              Delete
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
              Keep it
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2 border-t border-line pt-3">
          {k.current && (
            <Button
              size="sm"
              variant="primary"
              disabled={k.busy || !k.changed || !canSave}
              onClick={() => void k.save()}
            >
              Save
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            disabled={k.busy || !canSave || full}
            title={full ? `A list keeps at most ${MAX_LAYOUTS} saved layouts.` : undefined}
            onClick={() => {
              setName('');
              setNaming('new');
            }}
          >
            Save as new…
          </Button>
          {k.current && (
            <Button
              size="sm"
              variant="secondary"
              disabled={k.busy}
              onClick={() => {
                setName(k.current?.name ?? '');
                setNaming('rename');
              }}
            >
              Rename…
            </Button>
          )}
          {!isDefault && (
            <Button
              size="sm"
              variant="secondary"
              disabled={k.busy}
              onClick={() => void k.makeDefault()}
            >
              Make default
            </Button>
          )}
          {k.current && (
            <Button
              size="sm"
              variant="ghost"
              disabled={k.busy}
              onClick={() => setConfirmDelete(true)}
            >
              Delete…
            </Button>
          )}
          {k.changed && (
            <Button size="sm" variant="ghost" disabled={k.busy} onClick={k.revert}>
              Undo changes
            </Button>
          )}
        </div>
      )}
      {!k.current && (
        <p className="mt-2 text-xs text-ink-muted">
          System default is the list as shipped. Save as new to keep your changes.
        </p>
      )}
    </div>,
    document.body,
  );
}
