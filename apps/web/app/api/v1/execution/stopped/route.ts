import { stoppedRunsQuery } from '@tm/contracts';
import { listStoppedRuns } from '@tm/db';
import { api, readQuery } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/** Stopped runs for the Stopped filter, newest stop first, a page at a time (brief v0.2 §3.6). */
export const GET = api(async (request, { tx }) => {
  const q = readQuery(request, stoppedRunsQuery);
  return Response.json(await tx((t) => listStoppedRuns(t, q)));
});
