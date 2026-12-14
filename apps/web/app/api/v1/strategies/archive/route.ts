import { bulkArchiveStrategiesRequest } from '@tm/contracts';
import { setStrategiesArchived } from '@tm/db';
import { api, readJson } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/**
 * Archives or restores the named strategies (N727, ADR 0201). Running ones are
 * skipped and named in `skipped`, so one running strategy never fails the rest.
 */
export const POST = api(async (request, { tx, userId }) => {
  const body = await readJson(request, bulkArchiveStrategiesRequest);
  const result = await tx((t) => setStrategiesArchived(t, userId, body.ids, body.archived));
  return Response.json(result);
});
