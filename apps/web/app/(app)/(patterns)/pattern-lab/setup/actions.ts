'use server';

import { setStudioTiming, StudioTimingRefused } from '@tm/db';
import { STUDIO_TIMING_DEFAULTS } from '@tm/domain';
import { revalidatePath } from 'next/cache';
import { asAdmin } from '@/lib/server/admin';
import { requireTenant } from '@/lib/server/session';

export type StudioTimingState = { ok?: boolean; problems?: string[] };

/**
 * N949: the owner saves the Studio's job times on Patterns › Setup. Only a platform admin may (the
 * database function checks again); a setting outside the limits is refused with the reasons.
 */
export async function saveStudioTimingAction(
  _prev: StudioTimingState,
  form: FormData,
): Promise<StudioTimingState> {
  const tenant = await requireTenant();
  const text = (name: string) => String(form.get(name) ?? '').slice(0, 5);
  const input =
    form.get('reset') === '1'
      ? STUDIO_TIMING_DEFAULTS
      : {
          eveningAt: text('eveningAt'),
          nightAt: text('nightAt'),
          intradayUntil: text('intradayUntil'),
          discoverySlots: Number(form.get('discoverySlots')),
        };
  try {
    await asAdmin((tx) => setStudioTiming(tx, tenant.userId, input));
  } catch (error) {
    if (error instanceof StudioTimingRefused) return { problems: error.problems };
    throw error;
  }
  revalidatePath('/pattern-lab/setup');
  return { ok: true };
}
