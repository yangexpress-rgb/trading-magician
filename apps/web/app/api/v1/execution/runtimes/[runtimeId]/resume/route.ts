import { resumeRuntimeByUser } from '@tm/db';
import { api } from '@/lib/server/api';
import { requestSurface } from '@/lib/server/run-surface';

export const dynamic = 'force-dynamic';

export const POST = api<{ runtimeId: string }>(async (request, { tx, userId }, { runtimeId }) =>
  Response.json(
    await tx((t) => resumeRuntimeByUser(t, userId, runtimeId, undefined, requestSurface(request))),
  ),
);
