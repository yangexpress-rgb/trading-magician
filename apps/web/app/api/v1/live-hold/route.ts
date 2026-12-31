import { deployHoldState, releaseDeployHold } from '@tm/db';
import { z } from 'zod';
import { isAdmin } from '@/lib/server/admin';
import { api, HttpError, readJson } from '@/lib/server/api';
import { confirmLivePassword } from '@/lib/server/live-password';

export const dynamic = 'force-dynamic';

/**
 * N962 (ADR 0245): the hold on live orders after the live service starts on
 * new code: what it waits for, and the owner's release (admin, password).
 */
export const GET = api(async (_request, { tx }) => {
  const hold = await tx((t) => deployHoldState(t, undefined));
  return Response.json({
    hold: hold
      ? {
          commit: hold.commit.slice(0, 8),
          fullCommit: hold.commit,
          startedAt: hold.startedAt.toISOString(),
          simChecked: hold.simChecked,
          needsOwner: hold.needsOwner,
          released: hold.released,
          held: hold.held,
          reason: hold.reason ?? null,
        }
      : null,
  });
});

const Body = z.object({
  commit: z.string().min(1).max(64),
  password: z.string().max(200).optional(),
});

export const POST = api(async (request, { tx, userId }) => {
  if (!(await isAdmin())) throw new HttpError('not_found', 'Not found');
  const body = await readJson(request, Body);
  await confirmLivePassword(request, body.password);
  await tx((t) => releaseDeployHold(t, { userId, commit: body.commit, now: new Date() }));
  return Response.json({ ok: true });
});
