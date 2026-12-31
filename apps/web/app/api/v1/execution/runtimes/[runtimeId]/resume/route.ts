import { resumeRuntimeByUser, runtimeMode } from '@tm/db';
import { z } from 'zod';
import { api } from '@/lib/server/api';
import { confirmLivePassword } from '@/lib/server/live-password';
import { requestSurface } from '@/lib/server/run-surface';

export const dynamic = 'force-dynamic';

const Body = z.object({ password: z.string().max(200).optional() });

export const POST = api<{ runtimeId: string }>(async (request, { tx, userId }, { runtimeId }) => {
  // N961: a live run resumes only with the owner's password typed again.
  if ((await tx((t) => runtimeMode(t, runtimeId))) === 'live') {
    const raw: unknown = await request.json().catch(() => ({}));
    const body = Body.safeParse(raw);
    await confirmLivePassword(request, body.success ? body.data.password : undefined);
  }
  return Response.json(
    await tx((t) => resumeRuntimeByUser(t, userId, runtimeId, undefined, requestSurface(request))),
  );
});
