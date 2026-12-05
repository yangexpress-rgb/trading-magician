'use server';

import {
  createListLayout,
  deleteListLayout,
  listListLayouts,
  ListLayoutError,
  renameListLayout,
  saveListLayout,
  setDefaultListLayout,
  withTenant,
  type Transaction,
} from '@tm/db';
import { z } from 'zod';
import type { SavedLayout } from '@/lib/list-layout';
import { appDb } from '@/lib/server/db';
import { logger } from '@/lib/server/log';
import { requireTenant } from '@/lib/server/session';

/**
 * Saved list layouts (N590, ADR 0158): each call answers with the list's
 * layouts as they now stand, so the Layout panel redraws from the server.
 */
export type LayoutResult =
  { ok: true; layouts: SavedLayout[]; savedId?: string } | { ok: false; message: string };

const uuid = z.string().uuid();
const listId = z.string().regex(/^[a-z][a-z0-9.-]{0,63}$/);
const columns = z
  .array(
    z.object({
      id: z.string().max(64),
      visible: z.boolean(),
      width: z.number().finite().optional(),
    }),
  )
  .max(100);
const sort = z
  .array(z.object({ col: z.string().max(64), dir: z.enum(['asc', 'desc']) }))
  .max(2)
  .optional();
/** Column filters as the list keeps them (read back by the list); null keeps none. */
const filters = z.record(z.string().max(64), z.unknown()).nullable().optional();

async function run(
  what: string,
  list: string,
  fn: (tx: Transaction, userId: string) => Promise<string | undefined>,
): Promise<LayoutResult> {
  if (!listId.safeParse(list).success) return { ok: false, message: 'That list is not known.' };
  const tenant = await requireTenant();
  try {
    return await withTenant(appDb(), tenant, async (tx) => {
      const savedId = await fn(tx, tenant.userId);
      const rows = await listListLayouts(tx, list);
      const layouts: SavedLayout[] = rows.map((r) => ({
        id: r.id,
        name: r.name,
        columns: r.columns,
        sort: r.sort,
        filters: r.filters as SavedLayout['filters'],
        isDefault: r.isDefault,
      }));
      return savedId ? { ok: true as const, layouts, savedId } : { ok: true as const, layouts };
    });
  } catch (error) {
    if (error instanceof ListLayoutError) return { ok: false, message: error.message };
    logger().warn({ err: { name: (error as Error).name } }, `list layout: ${what} failed`);
    return { ok: false, message: 'That did not save. Try again.' };
  }
}

export async function loadLayouts(list: string): Promise<LayoutResult> {
  return run('load', list, async () => undefined);
}

export async function createLayout(input: {
  listId: string;
  name: string;
  columns: unknown;
  sort?: unknown;
  filters?: unknown;
  isDefault?: boolean;
}): Promise<LayoutResult> {
  const parsed = z
    .object({
      name: z.string().max(200),
      columns,
      sort,
      filters,
      isDefault: z.boolean().optional(),
    })
    .safeParse(input);
  if (!parsed.success) return { ok: false, message: 'That layout could not be saved.' };
  const { name, columns: c, isDefault } = parsed.data;
  return run('create', input.listId, async (tx, userId) => {
    const row = await createListLayout(tx, userId, {
      listId: input.listId,
      name,
      columns: c,
      sort: parsed.data.sort,
      filters: parsed.data.filters ?? null,
      isDefault: isDefault === true,
    });
    return row.id;
  });
}

export async function saveLayout(input: {
  listId: string;
  id: string;
  columns: unknown;
  sort?: unknown;
  filters?: unknown;
}): Promise<LayoutResult> {
  const parsed = z.object({ id: uuid, columns, sort, filters }).safeParse(input);
  if (!parsed.success) return { ok: false, message: 'That layout could not be saved.' };
  return run('save', input.listId, async (tx) => {
    await saveListLayout(tx, parsed.data.id, parsed.data.columns, {
      sort: parsed.data.sort,
      filters: parsed.data.filters ?? null,
    });
    return undefined;
  });
}

export async function renameLayout(input: {
  listId: string;
  id: string;
  name: string;
}): Promise<LayoutResult> {
  const parsed = z.object({ id: uuid, name: z.string().max(200) }).safeParse(input);
  if (!parsed.success) return { ok: false, message: 'That name could not be saved.' };
  return run('rename', input.listId, async (tx) => {
    await renameListLayout(tx, parsed.data.id, parsed.data.name);
    return undefined;
  });
}

export async function deleteLayout(input: { listId: string; id: string }): Promise<LayoutResult> {
  if (!uuid.safeParse(input.id).success) return { ok: false, message: 'That layout is not known.' };
  return run('delete', input.listId, async (tx) => {
    await deleteListLayout(tx, input.id);
    return undefined;
  });
}

/** `id` null makes System default the default again. */
export async function setDefaultLayout(input: {
  listId: string;
  id: string | null;
}): Promise<LayoutResult> {
  if (input.id !== null && !uuid.safeParse(input.id).success) {
    return { ok: false, message: 'That layout is not known.' };
  }
  return run('default', input.listId, async (tx) => {
    await setDefaultListLayout(tx, input.listId, input.id);
    return undefined;
  });
}
