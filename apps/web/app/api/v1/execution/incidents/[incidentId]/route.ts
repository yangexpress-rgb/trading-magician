import { incidentLogDetail } from '@tm/db';
import { api, errorResponse } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/** One incident: its rule in sentences and its whole history (brief v0.2 §7; N610). */
export const GET = api<{ incidentId: string }>(async (_request, { tx }, { incidentId }) => {
  const detail = await tx((t) => incidentLogDetail(t, incidentId));
  if (!detail) return errorResponse('not_found', 'No such incident');
  return Response.json(detail);
});
