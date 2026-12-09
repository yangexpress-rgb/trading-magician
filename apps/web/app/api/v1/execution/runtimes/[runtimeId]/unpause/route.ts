import { unpauseRuntimeByUser } from '@tm/db';
import { api } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/** N667 (ADR 0184): lifts a person's Pause; the run goes on from its next decision moment. */
export const POST = api<{ runtimeId: string }>(async (_request, { tx, userId }, { runtimeId }) => {
  await tx((t) => unpauseRuntimeByUser(t, userId, runtimeId));
  return Response.json({ ok: true });
});
