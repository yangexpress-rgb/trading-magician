'use server';

import { eq, recordAudit, schema, sql, withTenant } from '@tm/db';
import { CHAIN_LAYOUTS, type ChainLayout } from '@tm/domain';
import { appDb } from '@/lib/server/db';
import { requireTenant } from '@/lib/server/session';

/**
 * Saves the person's Option chain layout (N722, ADR 0200) as soon as it is
 * picked; the table has already switched, so this only remembers it. It is
 * the person's own profile row, so nobody else's view changes.
 */
export async function updateChainLayout(layout: string): Promise<{ ok: boolean }> {
  if (!(CHAIN_LAYOUTS as readonly string[]).includes(layout)) return { ok: false };
  const chainLayout = layout as ChainLayout;
  const tenant = await requireTenant();
  await withTenant(appDb(), tenant, async (tx) => {
    const [before] = await tx
      .select({ chainLayout: schema.profiles.chainLayout })
      .from(schema.profiles);
    if (before?.chainLayout === chainLayout) return;
    await tx
      .update(schema.profiles)
      .set({ chainLayout, rowVersion: sql`${schema.profiles.rowVersion} + 1` })
      .where(eq(schema.profiles.userId, tenant.userId));
    await recordAudit(tx, {
      userId: tenant.userId,
      actorType: 'user',
      action: 'profile.updated',
      resourceType: 'profile',
      resourceId: tenant.userId,
      context: { changedFields: ['chainLayout'] },
    });
  });
  return { ok: true };
}
