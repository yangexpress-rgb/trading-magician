import { pauseRuntimeByUser, runWorkingOrderCount } from '@tm/db';
import { api } from '@/lib/server/api';
import { requestSurface } from '@/lib/server/run-surface';

export const dynamic = 'force-dynamic';

/** N671: how many working orders a Pause of this run would cancel, for its confirmation. */
export const GET = api<{ runtimeId: string }>(async (_request, { tx }, { runtimeId }) =>
  Response.json({ workingOrders: await tx((t) => runWorkingOrderCount(t, runtimeId)) }),
);

/** N671 (ADR 0185): a person's Pause of one run. */
export const POST = api<{ runtimeId: string }>(async (request, { tx, userId }, { runtimeId }) =>
  Response.json(await tx((t) => pauseRuntimeByUser(t, userId, runtimeId, requestSurface(request)))),
);
