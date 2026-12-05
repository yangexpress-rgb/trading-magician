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
  sameFilters,
  sameLayout,
  sameSort,
  shownLayout,
  SYSTEM_LAYOUT,
  type LayoutColumn,
  type SavedLayout,
} from '@/lib/list-layout';
import {
  clampWidth,
  isFilterSet,
  parseListSort,
  toListSort,
  type ColumnFilters,
  type ListColumn,
  type ListSort,
} from '@/lib/list-table';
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

const PANEL_WIDTH = 320;
const SYSTEM = '';
/** The browser-remembered sort while System default is open (as before layouts: ADR 0157). */
const SORT_PREFIX = 'tm.listSort.';
/** Unsaved changes kept across one reload when a save could not reach the server. */
const DRAFT_PREFIX = 'tm.layoutDraft.';

/** What a layout keeps (N590, N592): columns, the first and second sort, and maybe filters. */
interface Arrangement {
  columns: LayoutColumn[];
  sort: ListSort[];
  /** Keep the list's column filters with the layout. */
  keepFilters: boolean;
}

interface Draft extends Arrangement {
  layoutId: string;
}

function readDraft(listId: string): Draft | null {
  try {
    const raw = window.sessionStorage.getItem(DRAFT_PREFIX + listId);
    window.sessionStorage.removeItem(DRAFT_PREFIX + listId);
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<Draft>;
    if (typeof d.layoutId !== 'string' || !Array.isArray(d.columns)) return null;
    return {
      layoutId: d.layoutId,
      columns: d.columns,
      sort: toListSort(d.sort),
      keepFilters: d.keepFilters === true,
    };
  } catch {
    return null;
  }
}

function writeDraft(listId: string, draft: Draft) {
  try {
    window.sessionStorage.setItem(DRAFT_PREFIX + listId, JSON.stringify(draft));
  } catch {
    // Storage can be blocked; the message still says what to do.
  }
}

/**
 * A list's saved layouts (N590, N592; brief v0.2 §4): the list opens in the
 * person's default (System default without one) with its columns, widths and
 * sort, and its column filters when the layout keeps them. Ticks, order,
 * widths and sorting change the list at once; Save keeps them in the layout.
 */
export function useListLayout<R>(
  listId: string | undefined,
  columns: readonly ListColumn<R>[],
  page: { filters: ColumnFilters; onFilters: (filters: ColumnFilters) => void },
): {
  /** False until the saved layouts have arrived, so the list never opens in the wrong one. */
  ready: boolean;
  layout: ShownLayout | undefined;
  onWidth: ((id: string, width: number) => void) | undefined;
  sort: ListSort[] | undefined;
  onSort: ((sort: ListSort[]) => void) | undefined;
  toolbar: ReactNode;
} {
  const [saved, setSaved] = useState<SavedLayout[] | null>(null);
  const [currentId, setCurrentId] = useState<string>(SYSTEM);
  const [working, setWorking] = useState<Arrangement | null>(null);
  const [browserSort, setBrowserSort] = useState<ListSort[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { filters, onFilters } = page;
  const filtersNow = useRef(filters);
  const onFiltersNow = useRef(onFilters);
  useEffect(() => {
    filtersNow.current = filters;
    onFiltersNow.current = onFilters;
  });

  useEffect(() => {
    if (!listId) return;
    try {
      setBrowserSort(parseListSort(window.localStorage.getItem(SORT_PREFIX + listId)));
    } catch {
      setBrowserSort([]);
    }
    let live = true;
    void loadLayouts(listId)
      .then((r) => {
        if (!live) return;
        if (!r.ok) {
          setError(r.message);
          setSaved([]);
          return;
        }
        const draft = readDraft(listId);
        const open =
          (draft && r.layouts.find((l) => l.id === draft.layoutId)) ??
          r.layouts.find((l) => l.isDefault);
        setSaved(r.layouts);
        setCurrentId(open?.id ?? SYSTEM);
        if (draft && (draft.layoutId === SYSTEM || open?.id === draft.layoutId)) {
          setWorking({ columns: draft.columns, sort: draft.sort, keepFilters: draft.keepFilters });
          setError('Your changes are back; save them now.');
        } else {
          setWorking(null);
        }
        // A layout's kept filters apply when the address brings none of its own.
        const kept = open?.filters;
        const anySet = Object.values(filtersNow.current).some(isFilterSet);
        if (!draft && kept && !anySet) onFiltersNow.current(kept);
      })
      .catch(() => {
        if (!live) return;
        setError('The saved layouts did not load. Reload the page to try again.');
        setSaved([]);
      });
    return () => {
      live = false;
    };
  }, [listId]);

  const current = saved?.find((l) => l.id === currentId);
  const base: Arrangement = useMemo(
    () =>
      current
        ? {
            columns: resolveLayout(columns, current.columns),
            sort: toListSort(current.sort),
            keepFilters: current.filters !== null,
          }
        : { columns: resolveLayout(columns, undefined), sort: browserSort, keepFilters: false },
    [columns, current, browserSort],
  );
  const now = working ?? base;
  const changed =
    !sameLayout(now.columns, base.columns) ||
    (current !== undefined && !sameSort(now.sort, base.sort)) ||
    now.keepFilters !== base.keepFilters ||
    (current !== undefined && now.keepFilters && !sameFilters(filters, current.filters ?? {}));

  const update = useCallback(
    (fn: (a: Arrangement) => Arrangement) => setWorking((w) => fn(w ?? base)),
    [base],
  );

  const onSort = useCallback(
    (next: ListSort[]) => {
      if (current) {
        update((a) => ({ ...a, sort: next }));
        return;
      }
      // System default: the sort is this browser's, as before layouts.
      setBrowserSort(next);
      setWorking((w) => (w ? { ...w, sort: next } : w));
      try {
        if (!listId) return;
        if (next.length > 0) {
          window.localStorage.setItem(SORT_PREFIX + listId, JSON.stringify(next));
        } else window.localStorage.removeItem(SORT_PREFIX + listId);
      } catch {
        // Storage can be blocked; the sort still applies on this page.
      }
    },
    [current, update, listId],
  );

  const onWidth = useCallback(
    (id: string, width: number) =>
      update((a) => ({
        ...a,
        columns: a.columns.map((c) => (c.id === id ? { ...c, width: clampWidth(width) } : c)),
      })),
    [update],
  );

  const id = listId ?? '';
  const apply = async (
    call: () => Promise<LayoutResult>,
    then?: (r: LayoutResult & { ok: true }) => void,
  ) => {
    setBusy(true);
    setError(null);
    try {
      const r = await call();
      if (!r.ok) {
        setError(r.message);
        return false;
      }
      setSaved(r.layouts);
      then?.(r);
      return true;
    } catch {
      // Most often the app was updated after this page opened, and the page's
      // save no longer matches the server. Keep the changes across a reload.
      if (listId) writeDraft(listId, { layoutId: currentId, ...now });
      setError(
        'That did not reach the server, often because the app was just updated. Reload the page: your changes come back, then save again.',
      );
      return false;
    } finally {
      setBusy(false);
    }
  };

  const payload = () => ({
    columns: now.columns,
    sort: now.sort,
    filters: now.keepFilters ? filters : null,
  });

  const controls: Controls = {
    saved,
    current,
    now,
    changed,
    error,
    busy,
    filtersSet: Object.values(filters).some(isFilterSet),
    pick: (next: string) => {
      setCurrentId(next);
      setWorking(null);
      setError(null);
      const kept = saved?.find((l) => l.id === next)?.filters;
      if (kept) onFilters(kept);
    },
    change: (cols: LayoutColumn[]) => update((a) => ({ ...a, columns: cols })),
    setSort: (sort: ListSort[]) => onSort(sort),
    setKeepFilters: (keepFilters: boolean) => update((a) => ({ ...a, keepFilters })),
    revert: () => {
      setWorking(null);
      if (current?.filters) onFilters(current.filters);
    },
    save: () =>
      current
        ? apply(
            () => saveLayout({ listId: id, id: current.id, ...payload() }),
            () => setWorking(null),
          )
        : Promise.resolve(false),
    saveAs: (name: string, isDefault: boolean) =>
      apply(
        () => createLayout({ listId: id, name, isDefault, ...payload() }),
        (r) => {
          if (r.savedId) setCurrentId(r.savedId);
          setWorking(null);
        },
      ),
    rename: (name: string) =>
      current
        ? apply(() => renameLayout({ listId: id, id: current.id, name }))
        : Promise.resolve(false),
    remove: () =>
      current
        ? apply(
            () => deleteLayout({ listId: id, id: current.id }),
            (r) => {
              const def = r.layouts.find((l) => l.isDefault);
              setCurrentId(def?.id ?? SYSTEM);
              setWorking(null);
            },
          )
        : Promise.resolve(false),
    makeDefault: () => apply(() => setDefaultLayout({ listId: id, id: current?.id ?? null })),
  };

  const shown: ShownLayout = useMemo(() => shownLayout(now.columns), [now.columns]);
  if (!listId) {
    return {
      ready: true,
      layout: undefined,
      onWidth: undefined,
      sort: undefined,
      onSort: undefined,
      toolbar: null,
    };
  }
  return {
    ready: saved !== null,
    layout: shown,
    onWidth,
    sort: now.sort,
    onSort,
    toolbar: <LayoutControl columns={columns} controls={controls} />,
  };
}

type Controls = {
  saved: SavedLayout[] | null;
  current: SavedLayout | undefined;
  now: Arrangement;
  changed: boolean;
  error: string | null;
  busy: boolean;
  /** Whether the list has column filters on now. */
  filtersSet: boolean;
  pick: (id: string) => void;
  change: (next: LayoutColumn[]) => void;
  setSort: (sort: ListSort[]) => void;
  setKeepFilters: (keep: boolean) => void;
  revert: () => void;
  save: () => Promise<boolean>;
  saveAs: (name: string, isDefault: boolean) => Promise<boolean>;
  rename: (name: string) => Promise<boolean>;
  remove: () => Promise<boolean>;
  makeDefault: () => Promise<boolean>;
};

/**
 * The picker with the current layout's name, the Layout button that opens the
 * panel, and, once something changed, Save (or Save as new on System default)
 * right beside them.
 */
function LayoutControl<R>({
  columns,
  controls: k,
}: {
  columns: readonly ListColumn<R>[];
  controls: Controls;
}) {
  const [open, setOpen] = useState<null | 'edit' | 'new'>(null);
  const button = useRef<HTMLButtonElement>(null);
  const systemIsDefault = !k.saved?.some((l) => l.isDefault);
  const canSave = anyShown(k.now.columns);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        ref={button}
        type="button"
        className={buttonClasses('secondary', 'sm')}
        aria-expanded={open !== null}
        aria-haspopup="dialog"
        onClick={() => setOpen((o) => (o ? null : 'edit'))}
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
      {k.changed && (
        <>
          <span className="text-xs text-ink-muted">Changed, not saved</span>
          {k.current ? (
            <Button
              size="sm"
              variant="primary"
              disabled={k.busy || !canSave}
              onClick={() => void k.save()}
            >
              Save
            </Button>
          ) : (
            <Button
              size="sm"
              variant="primary"
              disabled={k.busy || !canSave}
              onClick={() => setOpen('new')}
            >
              Save as new…
            </Button>
          )}
        </>
      )}
      {k.error && !open && (
        <span role="alert" className="text-xs text-danger">
          {k.error}
        </span>
      )}
      {open && (
        <LayoutPanel
          key={open}
          columns={columns}
          controls={k}
          anchor={button.current}
          startNaming={open === 'new'}
          onClose={() => setOpen(null)}
        />
      )}
    </div>
  );
}

/**
 * The Layout panel (brief §4): actions first (Save, Save as new, Rename,
 * Make default, Delete), then the sort, whether to keep the column filters,
 * and every column with a tick to show it and a handle to drag it (or Move
 * up / Move down). Not modal: the list behind changes as you go.
 */
function LayoutPanel<R>({
  columns,
  controls: k,
  anchor,
  startNaming,
  onClose,
}: {
  columns: readonly ListColumn<R>[];
  controls: Controls;
  anchor: HTMLElement | null;
  startNaming: boolean;
  onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [pos, setPos] = useState<{
    top?: number;
    bottom?: number;
    left: number;
    maxHeight: number;
  } | null>(null);
  const [naming, setNaming] = useState<'new' | 'rename' | null>(startNaming ? 'new' : null);
  const [name, setName] = useState('');
  const [asDefault, setAsDefault] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const labels = useMemo(() => new Map(columns.map((c) => [c.id, c.label])), [columns]);
  const sortable = useMemo(() => columns.filter((c) => c.sortValue !== undefined), [columns]);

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

  const layout = k.now.columns;
  const canSave = anyShown(layout);
  const full = (k.saved?.length ?? 0) >= MAX_LAYOUTS;
  const isDefault = k.current ? k.current.isDefault : !k.saved?.some((l) => l.isDefault);
  const [first, second] = k.now.sort;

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

  /** The row under the pointer while a handle is dragged (pointer events: mouse, pen, touch). */
  const rowAt = (y: number) => {
    const rows = list.current ? [...list.current.children] : [];
    const i = rows.findIndex((el) => {
      const r = el.getBoundingClientRect();
      return y < r.top + r.height / 2;
    });
    return i === -1 ? rows.length - 1 : i;
  };

  const sortSelect = (
    label: string,
    key: ListSort | undefined,
    onPick: (col: string, dir: ListSort['dir']) => void,
    skip?: string,
  ) => (
    <div className="flex items-center gap-1">
      <label className="flex min-w-0 flex-1 items-center gap-2 text-xs text-ink-muted">
        <span className="w-14 shrink-0">{label}</span>
        <select
          aria-label={label}
          className="h-7 min-w-0 flex-1 rounded border border-line bg-surface px-1 text-sm text-ink"
          value={key?.col ?? ''}
          onChange={(e) => onPick(e.target.value, key?.dir ?? 'asc')}
        >
          <option value="">{skip ? 'Nothing' : 'List order'}</option>
          {sortable
            .filter((c) => c.id !== skip)
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
        </select>
      </label>
      <select
        aria-label={`${label} direction`}
        className="h-7 rounded border border-line bg-surface px-1 text-sm text-ink"
        value={key?.dir ?? 'asc'}
        disabled={!key}
        onChange={(e) => key && onPick(key.col, e.target.value as ListSort['dir'])}
      >
        <option value="asc">Low to high</option>
        <option value="desc">High to low</option>
      </select>
    </div>
  );

  if (!pos) return null;
  return createPortal(
    <div
      ref={panel}
      role="dialog"
      aria-label="Layout"
      style={{ ...pos, width: PANEL_WIDTH }}
      className="fixed z-40 flex flex-col overflow-hidden rounded-md border border-line bg-surface text-sm text-ink shadow-lg"
    >
      {/* Actions first, so Save is always in reach however long the column list. */}
      <div className="space-y-2 border-b border-line p-3">
        <p className="text-xs font-semibold text-ink-muted">
          {k.current?.name ?? SYSTEM_LAYOUT}
          {isDefault ? ' · default' : ''}
          {k.changed ? ' · changed, not saved' : ''}
        </p>
        {naming ? (
          <form
            className="space-y-2"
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
          <div className="space-y-2">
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
          <div className="flex flex-wrap gap-2">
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
        {!canSave && (
          <p role="alert" className="text-xs text-danger">
            Tick at least one column. A layout with no column shown can&apos;t be saved.
          </p>
        )}
        {k.error && (
          <p role="alert" className="text-xs text-danger">
            {k.error}
          </p>
        )}
        {!k.current && (
          <p className="text-xs text-ink-muted">
            System default is the list as shipped. Save as new to keep your changes.
          </p>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <div className="space-y-1.5 border-b border-line pb-3">
          {sortSelect('Sort by', first, (col, dir) =>
            k.setSort(
              col === '' ? [] : [{ col, dir }, ...(second && second.col !== col ? [second] : [])],
            ),
          )}
          {first &&
            sortSelect(
              'Then by',
              second,
              (col, dir) => k.setSort(col === '' ? [first] : [first, { col, dir }]),
              first.col,
            )}
          <p className="text-xs text-ink-muted">Shift+click a header to sort by it second.</p>
          <label className="flex items-center gap-2 pt-1 text-xs">
            <input
              type="checkbox"
              checked={k.now.keepFilters}
              onChange={(e) => k.setKeepFilters(e.target.checked)}
            />
            Keep column filters with this layout
            {k.now.keepFilters && !k.filtersSet ? ' (none on now)' : ''}
          </label>
        </div>

        <ul ref={list} aria-label="Columns" className="mt-2 space-y-0.5">
          {layout.map((c, i) => {
            const label = labels.get(c.id) ?? c.id;
            const target = drag !== null && drag.to === i && drag.from !== i;
            return (
              <li
                key={c.id}
                className={cx(
                  'flex items-center gap-2 rounded px-1 py-0.5 hover:bg-surface-2',
                  drag?.from === i && 'opacity-50',
                  target && 'border-accent',
                  target && (drag.to < drag.from ? 'border-t-2' : 'border-b-2'),
                )}
              >
                <span
                  aria-hidden
                  title="Drag to move"
                  data-drag-handle
                  className="cursor-grab touch-none px-0.5 text-ink-muted select-none"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    e.currentTarget.setPointerCapture(e.pointerId);
                    setDrag({ from: i, to: i });
                  }}
                  onPointerMove={(e) => {
                    if (drag) setDrag({ from: drag.from, to: rowAt(e.clientY) });
                  }}
                  onPointerUp={() => {
                    if (drag && drag.to !== drag.from) {
                      k.change(moveColumn(layout, drag.from, drag.to));
                    }
                    setDrag(null);
                  }}
                  onPointerCancel={() => setDrag(null)}
                >
                  ⋮⋮
                </span>
                <label className="flex min-w-0 flex-1 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={c.visible}
                    onChange={(e) =>
                      k.change(
                        layout.map((x) =>
                          x.id === c.id ? { ...x, visible: e.target.checked } : x,
                        ),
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
      </div>
    </div>,
    document.body,
  );
}
