'use server';

import { eq, recordAudit, schema, sql, withTenant } from '@tm/db';
import { revalidatePath } from 'next/cache';
import { asPhoneAppearance, phoneAppearanceSchema } from '@/lib/phone-appearance';
import { profileUpdateSchema } from '@/lib/profile';
import { textStyleSchema } from '@/lib/text-style';
import { themeSchema } from '@/lib/theme';
import { appDb } from '@/lib/server/db';
import { requireTenant } from '@/lib/server/session';

export interface ProfileFormState {
  status: 'idle' | 'saved' | 'invalid';
  errors?: Partial<Record<'displayName' | 'timezone' | 'baseCurrency' | 'locale', string>>;
}

export async function updateProfile(
  _prev: ProfileFormState,
  form: FormData,
): Promise<ProfileFormState> {
  const tenant = await requireTenant();
  const parsed = profileUpdateSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success) {
    const errors: ProfileFormState['errors'] = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path[0] as keyof NonNullable<ProfileFormState['errors']>;
      errors[key] ??= issue.message;
    }
    return { status: 'invalid', errors };
  }

  await withTenant(appDb(), tenant, async (tx) => {
    const [before] = await tx.select().from(schema.profiles);
    await tx
      .update(schema.profiles)
      .set({ ...parsed.data, rowVersion: sql`${schema.profiles.rowVersion} + 1` })
      .where(eq(schema.profiles.userId, tenant.userId));
    const changed = before
      ? (Object.keys(parsed.data) as (keyof typeof parsed.data)[]).filter(
          (k) => before[k] !== parsed.data[k],
        )
      : [];
    await recordAudit(tx, {
      userId: tenant.userId,
      actorType: 'user',
      action: 'profile.updated',
      resourceType: 'profile',
      resourceId: tenant.userId,
      context: { changedFields: changed },
    });
  });
  revalidatePath('/settings', 'layout');
  return { status: 'saved' };
}

/**
 * Saves the app's colour theme (N454) as soon as it is picked; the page has
 * already switched to it, so this only remembers it for every later page.
 */
export async function updateTheme(theme: string): Promise<{ ok: boolean }> {
  const tenant = await requireTenant();
  const parsed = themeSchema.safeParse(theme);
  if (!parsed.success) return { ok: false };
  await withTenant(appDb(), tenant, async (tx) => {
    const [before] = await tx.select({ theme: schema.profiles.theme }).from(schema.profiles);
    if (before?.theme === parsed.data) return;
    await tx
      .update(schema.profiles)
      .set({ theme: parsed.data, rowVersion: sql`${schema.profiles.rowVersion} + 1` })
      .where(eq(schema.profiles.userId, tenant.userId));
    await recordAudit(tx, {
      userId: tenant.userId,
      actorType: 'user',
      action: 'profile.updated',
      resourceType: 'profile',
      resourceId: tenant.userId,
      context: { changedFields: ['theme'] },
    });
  });
  revalidatePath('/', 'layout');
  return { ok: true };
}

/**
 * Saves the fonts and text sizes (N455) as soon as one is changed; the page
 * has already switched to them. An empty object puts back the normal look.
 */
export async function updateTextStyle(textStyle: unknown): Promise<{ ok: boolean }> {
  const tenant = await requireTenant();
  const parsed = textStyleSchema.safeParse(textStyle);
  if (!parsed.success) return { ok: false };
  await withTenant(appDb(), tenant, async (tx) => {
    await tx
      .update(schema.profiles)
      .set({ textStyle: parsed.data, rowVersion: sql`${schema.profiles.rowVersion} + 1` })
      .where(eq(schema.profiles.userId, tenant.userId));
    await recordAudit(tx, {
      userId: tenant.userId,
      actorType: 'user',
      action: 'profile.updated',
      resourceType: 'profile',
      resourceId: tenant.userId,
      context: { changedFields: ['textStyle'] },
    });
  });
  revalidatePath('/', 'layout');
  return { ok: true };
}

/**
 * Saves the phone's own theme and text settings (N546) as soon as one is
 * changed. Anything left out follows the computer's on phones.
 */
export async function updatePhoneAppearance(value: unknown): Promise<{ ok: boolean }> {
  const tenant = await requireTenant();
  const parsed = phoneAppearanceSchema.safeParse(value);
  if (!parsed.success) return { ok: false };
  // The phone has no sidebar.
  const textStyle = { ...parsed.data.textStyle };
  delete textStyle.sidebar;
  // Normal bottom bar values are not stored (N547).
  const phoneAppearance = asPhoneAppearance({ ...parsed.data, textStyle });
  await withTenant(appDb(), tenant, async (tx) => {
    await tx
      .update(schema.profiles)
      .set({ phoneAppearance, rowVersion: sql`${schema.profiles.rowVersion} + 1` })
      .where(eq(schema.profiles.userId, tenant.userId));
    await recordAudit(tx, {
      userId: tenant.userId,
      actorType: 'user',
      action: 'profile.updated',
      resourceType: 'profile',
      resourceId: tenant.userId,
      context: { changedFields: ['phoneAppearance'] },
    });
  });
  revalidatePath('/', 'layout');
  return { ok: true };
}
