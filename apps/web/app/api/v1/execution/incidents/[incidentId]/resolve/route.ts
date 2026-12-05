import { resolveIncidentRequest } from '@tm/contracts';
import { getExecutionStatus, resolveIncidentByUser } from '@tm/db';
import { api, errorResponse, readJson } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/**
 * A person marks an incident as dealt with (§8.5). Paused strategies stay paused.
 * A rule's Hard error is refused while its conditions still hold (brief v0.2
 * §5); the refusal is kept in the incident's history, so it commits first.
 */
export const POST = api<{ incidentId: string }>(async (request, { tx, userId }, { incidentId }) => {
  const { note } = await readJson(request, resolveIncidentRequest);
  const result = await tx(async (t) => {
    const outcome = await resolveIncidentByUser(t, { userId, incidentId, note });
    return outcome.kind === 'refused' ? outcome : await getExecutionStatus(t);
  });
  if ('kind' in result) return errorResponse('invalid_state', result.message);
  return Response.json(result);
});
