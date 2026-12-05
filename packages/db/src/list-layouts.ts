import { and, asc, eq, ne, sql } from 'drizzle-orm';
import type { Transaction } from './client';
import { listLayouts, type ListLayoutColumn, type ListLayoutSort } from './schema';

/**
 * Saved list layouts (N590, ADR 0158; list layouts brief v0.2 §4): each
 * person's named arrangements of one list (which columns show, in what
 * order, how wide), and at most one default per list. Row-level security
 * keeps them the person's own. System default is never stored: it is the
 * list's column registry, and having no default row means it is in use.
 */

export const MAX_LIST_LAYOUTS = 10;
export const MAX_LAYOUT_NAME = 40;
export const MAX_LAYOUT_COLUMNS = 100;
export const SYSTEM_LAYOUT_NAME = 'System default';
const LAYOUT_MIN_WIDTH = 48;
const LAYOUT_MAX_WIDTH = 640;
const LIST_ID = /^[a-z][a-z0-9.-]{0,63}$/;
const COLUMN_ID = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/** A column as callers send it; a missing width means none was dragged. */
export type ListLayoutColumnInput = { id: string; visible: boolean; width?: number | undefined };

/** Saved column filters are kept as the list sent them, within this size. */
export const MAX_LAYOUT_FILTERS_BYTES = 8_000;
const MAX_SORT_KEYS = 2;

export class ListLayoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ListLayoutError';
  }
}

export interface ListLayoutRow {
  id: string;
  listId: string;
  name: string;
  columns: ListLayoutColumn[];
  sort: ListLayoutSort[];
  filters: Record<string, unknown> | null;
  isDefault: boolean;
  updatedAt: string;
}

/** What a layout keeps besides its columns (N592): sort, and column filters when asked. */
export interface ListLayoutExtras {
  sort?: readonly { col: string; dir: string }[] | undefined;
  filters?: Record<string, unknown> | null | undefined;
}

const fields = {
  id: listLayouts.id,
  listId: listLayouts.listId,
  name: listLayouts.name,
  columns: listLayouts.columns,
  sort: listLayouts.sort,
  filters: listLayouts.filters,
  isDefault: listLayouts.isDefault,
  updatedAt: listLayouts.updatedAt,
};

function toRow(r: {
  id: string;
  listId: string;
  name: string;
  columns: ListLayoutColumn[];
  sort: ListLayoutSort[];
  filters: Record<string, unknown> | null;
  isDefault: boolean;
  updatedAt: Date;
}): ListLayoutRow {
  return { ...r, updatedAt: r.updatedAt.toISOString() };
}

function checkListId(listId: string): string {
  if (!LIST_ID.test(listId)) throw new ListLayoutError('That list is not known.');
  return listId;
}

/** A trimmed name, refused when empty, too long or the System default's own. */
export function normalizeLayoutName(raw: string): string {
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name) throw new ListLayoutError('Give the layout a name.');
  if (name.length > MAX_LAYOUT_NAME) {
    throw new ListLayoutError(`Keep the name to ${MAX_LAYOUT_NAME} characters.`);
  }
  if (name.toLowerCase() === SYSTEM_LAYOUT_NAME.toLowerCase()) {
    throw new ListLayoutError(
      `“${SYSTEM_LAYOUT_NAME}” is the list's own layout. Pick another name.`,
    );
  }
  return name;
}

/**
 * The columns as stored: known-shaped ids once each, widths kept within
 * bounds, and at least one column shown (brief §4 guard).
 */
export function normalizeLayoutColumns(raw: readonly ListLayoutColumnInput[]): ListLayoutColumn[] {
  const seen = new Set<string>();
  const out: ListLayoutColumn[] = [];
  for (const c of raw.slice(0, MAX_LAYOUT_COLUMNS)) {
    if (!COLUMN_ID.test(c.id) || seen.has(c.id)) continue;
    seen.add(c.id);
    const col: ListLayoutColumn = { id: c.id, visible: c.visible === true };
    if (typeof c.width === 'number' && Number.isFinite(c.width)) {
      col.width = Math.round(Math.min(LAYOUT_MAX_WIDTH, Math.max(LAYOUT_MIN_WIDTH, c.width)));
    }
    out.push(col);
  }
  if (!out.some((c) => c.visible)) {
    throw new ListLayoutError('Show at least one column.');
  }
  return out;
}

/** First and second sort: known-shaped column ids once each, at most two. */
export function normalizeLayoutSort(raw: ListLayoutExtras['sort']): ListLayoutSort[] {
  const out: ListLayoutSort[] = [];
  for (const k of raw ?? []) {
    if (!COLUMN_ID.test(k.col) || (k.dir !== 'asc' && k.dir !== 'desc')) continue;
    if (out.some((o) => o.col === k.col)) continue;
    out.push({ col: k.col, dir: k.dir });
    if (out.length === MAX_SORT_KEYS) break;
  }
  return out;
}

/** Column filters as given (the list reads them back), or null; refused when too large. */
export function normalizeLayoutFilters(
  raw: ListLayoutExtras['filters'],
): Record<string, unknown> | null {
  if (!raw) return null;
  if (JSON.stringify(raw).length > MAX_LAYOUT_FILTERS_BYTES) {
    throw new ListLayoutError('Those filters are too long to keep with a layout.');
  }
  return raw;
}

/** The person's saved layouts for one list, by name. */
export async function listListLayouts(tx: Transaction, listId: string): Promise<ListLayoutRow[]> {
  const rows = await tx
    .select(fields)
    .from(listLayouts)
    .where(and(eq(listLayouts.listId, checkListId(listId)), eq(listLayouts.scope, 'any')))
    .orderBy(asc(listLayouts.name));
  return rows.map(toRow);
}

async function nameTaken(tx: Transaction, listId: string, name: string, except?: string) {
  const [row] = await tx
    .select({ id: listLayouts.id })
    .from(listLayouts)
    .where(
      and(
        eq(listLayouts.listId, listId),
        sql`lower(${listLayouts.name}) = lower(${name})`,
        except ? ne(listLayouts.id, except) : undefined,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Saves a new named layout ("Save as new…"); optionally makes it the default. */
export async function createListLayout(
  tx: Transaction,
  userId: string,
  input: {
    listId: string;
    name: string;
    columns: readonly ListLayoutColumnInput[];
    isDefault?: boolean;
  } & ListLayoutExtras,
): Promise<ListLayoutRow> {
  const listId = checkListId(input.listId);
  const name = normalizeLayoutName(input.name);
  const columns = normalizeLayoutColumns(input.columns);
  const sort = normalizeLayoutSort(input.sort);
  const filters = normalizeLayoutFilters(input.filters);
  // One person saving twice at once must not slip past the cap.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`list_layout:${userId}:${listId}`}))`,
  );
  const [{ n } = { n: 0 }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(listLayouts)
    .where(eq(listLayouts.listId, listId));
  if (n >= MAX_LIST_LAYOUTS) {
    throw new ListLayoutError(
      `A list keeps at most ${MAX_LIST_LAYOUTS} saved layouts. Delete one to save another.`,
    );
  }
  if (await nameTaken(tx, listId, name)) {
    throw new ListLayoutError(`There is already a layout called “${name}”.`);
  }
  if (input.isDefault) await clearDefault(tx, listId);
  const [row] = await tx
    .insert(listLayouts)
    .values({ userId, listId, name, columns, sort, filters, isDefault: input.isDefault === true })
    .returning(fields);
  if (!row) throw new ListLayoutError('That layout did not save.');
  return toRow(row);
}

/** "Save": replaces a saved layout's columns, sort and kept filters. */
export async function saveListLayout(
  tx: Transaction,
  layoutId: string,
  columns: readonly ListLayoutColumnInput[],
  extras: ListLayoutExtras = {},
): Promise<ListLayoutRow> {
  const [row] = await tx
    .update(listLayouts)
    .set({
      columns: normalizeLayoutColumns(columns),
      sort: normalizeLayoutSort(extras.sort),
      filters: normalizeLayoutFilters(extras.filters),
      updatedAt: new Date(),
    })
    .where(eq(listLayouts.id, layoutId))
    .returning(fields);
  if (!row) throw new ListLayoutError('That layout no longer exists.');
  return toRow(row);
}

export async function renameListLayout(
  tx: Transaction,
  layoutId: string,
  rawName: string,
): Promise<ListLayoutRow> {
  const name = normalizeLayoutName(rawName);
  const [current] = await tx
    .select({ listId: listLayouts.listId })
    .from(listLayouts)
    .where(eq(listLayouts.id, layoutId));
  if (!current) throw new ListLayoutError('That layout no longer exists.');
  if (await nameTaken(tx, current.listId, name, layoutId)) {
    throw new ListLayoutError(`There is already a layout called “${name}”.`);
  }
  const [row] = await tx
    .update(listLayouts)
    .set({ name, updatedAt: new Date() })
    .where(eq(listLayouts.id, layoutId))
    .returning(fields);
  if (!row) throw new ListLayoutError('That layout no longer exists.');
  return toRow(row);
}

/** Deleting the default leaves no default, so the list opens in System default. */
export async function deleteListLayout(tx: Transaction, layoutId: string): Promise<void> {
  await tx.delete(listLayouts).where(eq(listLayouts.id, layoutId));
}

async function clearDefault(tx: Transaction, listId: string) {
  await tx
    .update(listLayouts)
    .set({ isDefault: false, updatedAt: new Date() })
    .where(
      and(
        eq(listLayouts.listId, listId),
        eq(listLayouts.scope, 'any'),
        eq(listLayouts.isDefault, true),
      ),
    );
}

/** Makes a saved layout the list's default, or System default when `layoutId` is null. */
export async function setDefaultListLayout(
  tx: Transaction,
  listId: string,
  layoutId: string | null,
): Promise<void> {
  checkListId(listId);
  await clearDefault(tx, listId);
  if (layoutId === null) return;
  const [row] = await tx
    .update(listLayouts)
    .set({ isDefault: true, updatedAt: new Date() })
    .where(and(eq(listLayouts.id, layoutId), eq(listLayouts.listId, listId)))
    .returning({ id: listLayouts.id });
  if (!row) throw new ListLayoutError('That layout no longer exists.');
}
