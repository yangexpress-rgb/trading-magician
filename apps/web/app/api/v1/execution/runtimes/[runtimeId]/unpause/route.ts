import { unpauseRuntimeByUser } from '@tm/db';
import { api } from '@/lib/server/api';
import { requestSurface } from '@/lib/server/run-surface';

export const dynamic = 'force-dynamic';

/** N671 (ADR 0185): lifts a person's Pause; the run goes on from its next decision moment. */
export const POST = api<{ runtimeId: string }>(async (request, { tx, userId }, { runtimeId }) => {
  await tx((t) => unpauseRuntimeByUser(t, userId, runtimeId, undefined, requestSurface(request)));
  return Response.json({ ok: true });
});
