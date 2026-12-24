'use server';

import {
  BACKTEST_RUNS_ON,
  pairCompanion,
  renameCompanion,
  setBacktestRunsOn,
  unpairCompanion,
  withTenant,
} from '@tm/db';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { appDb } from '@/lib/server/db';
import { asAdmin } from '@/lib/server/admin';
import { requireTenant } from '@/lib/server/session';

export type PairResult = { ok: true; token: string } | { ok: false; message: string };

/** Pairs a Local Companion (ADR 0116): the token is shown once, here. */
export async function pairResearchCompanion(): Promise<PairResult> {
  const tenant = await requireTenant();
  const { token } = await withTenant(appDb(), tenant, (tx) => pairCompanion(tx, tenant.userId));
  revalidatePath('/settings/research-storage');
  return { ok: true, token };
}

/** Names the computer a pairing is for (N809). */
export async function renameResearchCompanion(id: string, name: string): Promise<void> {
  const tenant = await requireTenant();
  if (!z.uuid().safeParse(id).success || !name.trim()) return;
  await withTenant(appDb(), tenant, (tx) => renameCompanion(tx, tenant.userId, id, name));
  revalidatePath('/settings/research-storage');
}

/** Unpairs a companion with immediate effect. */
export async function unpairResearchCompanion(id: string): Promise<void> {
  const tenant = await requireTenant();
  if (!z.uuid().safeParse(id).success) return;
  await withTenant(appDb(), tenant, (tx) => unpairCompanion(tx, tenant.userId, id));
  revalidatePath('/settings/research-storage');
}

/**
 * N817: the owner's click, "Back tests run on: Railway / Mac Studio". Only a platform admin
 * may change it (the database function checks again); nothing changes it by itself.
 */
export async function setBacktestRunner(runsOn: string): Promise<void> {
  const parsed = z.enum(BACKTEST_RUNS_ON).safeParse(runsOn);
  if (!parsed.success) return;
  const tenant = await requireTenant();
  await asAdmin((tx) => setBacktestRunsOn(tx, tenant.userId, parsed.data));
  revalidatePath('/settings/research-storage');
}
