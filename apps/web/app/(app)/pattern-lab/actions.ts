'use server';

import { chooseLabHost, sharedFeedOwner, withTenant } from '@tm/db';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireAdmin } from '@/lib/server/admin';
import { appDb } from '@/lib/server/db';

export type ChooseHostState = { error?: string; done?: boolean };

/**
 * Pattern Lab › Advanced: make another paired computer the ML host
 * (requirements v0.1 §9 M1, N740). Admins only; the database function checks
 * again that the computer is the research producer's live companion pairing.
 */
export async function chooseHostAction(
  _prev: ChooseHostState,
  form: FormData,
): Promise<ChooseHostState> {
  const tenant = await requireAdmin();
  const id = z.uuid().safeParse(form.get('connectionId'));
  if (!id.success) return { error: 'Pick one of the paired computers.' };
  try {
    await withTenant(appDb(), tenant, async (tx) => {
      const producer = await sharedFeedOwner(tx);
      if (!producer) throw new Error('No research producer is set up.');
      await chooseLabHost(tx, {
        producerUserId: producer,
        connectionId: id.data,
        byUserId: tenant.userId,
      });
    });
  } catch {
    return { error: 'That computer could not be made the ML host. Is it still paired?' };
  }
  revalidatePath('/pattern-lab');
  return { done: true };
}
