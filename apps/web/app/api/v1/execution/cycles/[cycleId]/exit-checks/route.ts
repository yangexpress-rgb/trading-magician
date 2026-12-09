import { listCycleExitChecks } from '@tm/db';
import { api } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/** A cycle's recorded Exit when checks, newest first (N657). */
export const GET = api<{ cycleId: string }>(async (_request, { tx }, { cycleId }) =>
  Response.json(await tx((t) => listCycleExitChecks(t, cycleId))),
);
