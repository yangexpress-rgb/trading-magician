import { startWhatIfRequest } from '@tm/contracts';
import { api, readJson } from '@/lib/server/api';
import { queueWhatIf } from '@/lib/server/what-if-start';

export const dynamic = 'force-dynamic';

/**
 * N1006 (ADR 0267): "What if": scores this copy against the strategy it changes, on two whole
 * runs, and counts the try. Returns the try's id and the copy's ledger.
 */
export const POST = api<{ id: string }>(async (request, { tx, userId }, { id }) => {
  const asked = await readJson(request, startWhatIfRequest);
  return Response.json(await tx((t) => queueWhatIf(t, userId, id, asked)), { status: 202 });
});
