import type { IncidentLogDto } from '@tm/contracts';
import { listIncidentLog } from '@tm/db';
import { api } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/** Execution › Incidents (brief v0.2 §7; N610): every incident, open ones first. */
export const GET = api(async (_request, { tx }) => {
  const { rows, total } = await tx((t) => listIncidentLog(t));
  const body: IncidentLogDto = { incidents: rows, total };
  return Response.json(body);
});
