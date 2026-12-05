import type { ListColumn } from './list-table';

/**
 * List layouts (N590, ADR 0158; brief v0.2 §4): a layout is every column of
 * a list in its left-to-right order, each shown or hidden, with a width once
 * dragged. System default is the registry itself and is never stored.
 */

export interface LayoutColumn {
  id: string;
  visible: boolean;
  width?: number;
}

/** A saved layout as the server returns it. */
export interface SavedLayout {
  id: string;
  name: string;
  columns: LayoutColumn[];
  isDefault: boolean;
}

export const SYSTEM_LAYOUT = 'System default';
export const MAX_LAYOUTS = 10;

/** The registry's own arrangement: shipped order and visibility, shipped widths. */
export function systemLayout<R>(columns: readonly ListColumn<R>[]): LayoutColumn[] {
  return columns.map((c) => ({ id: c.id, visible: !c.hidden }));
}

/**
 * A saved layout against today's registry: columns it names, in its order;
 * columns it doesn't know yet join visible at the end; columns the list no
 * longer has drop out (brief §4).
 */
export function resolveLayout<R>(
  columns: readonly ListColumn<R>[],
  saved: readonly LayoutColumn[] | undefined,
): LayoutColumn[] {
  if (!saved) return systemLayout(columns);
  const known = new Set(columns.map((c) => c.id));
  const out: LayoutColumn[] = [];
  const seen = new Set<string>();
  for (const c of saved) {
    if (!known.has(c.id) || seen.has(c.id)) continue;
    seen.add(c.id);
    out.push(c.width === undefined ? { id: c.id, visible: c.visible } : { ...c });
  }
  for (const c of columns) if (!seen.has(c.id)) out.push({ id: c.id, visible: true });
  return out;
}

/** What the table draws: shown ids in order, and widths. */
export function shownLayout(layout: readonly LayoutColumn[]): {
  order: string[];
  widths: Record<string, number>;
} {
  const widths: Record<string, number> = {};
  for (const c of layout) if (c.width !== undefined) widths[c.id] = c.width;
  return { order: layout.filter((c) => c.visible).map((c) => c.id), widths };
}

export const anyShown = (layout: readonly LayoutColumn[]) => layout.some((c) => c.visible);

/** Moves the column at `from` to sit at `to` (indexes in the layout). */
export function moveColumn(layout: readonly LayoutColumn[], from: number, to: number) {
  if (from === to || from < 0 || from >= layout.length) return [...layout];
  const out = [...layout];
  const [c] = out.splice(from, 1);
  if (c) out.splice(Math.max(0, Math.min(out.length, to)), 0, c);
  return out;
}

export const sameLayout = (a: readonly LayoutColumn[], b: readonly LayoutColumn[]) =>
  a.length === b.length &&
  a.every((c, i) => {
    const d = b[i];
    return d !== undefined && c.id === d.id && c.visible === d.visible && c.width === d.width;
  });
