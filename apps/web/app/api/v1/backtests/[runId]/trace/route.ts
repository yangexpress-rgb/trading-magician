import { listBacktestTrace } from '@tm/db';
import { api } from '@/lib/server/api';
import { researchFor } from '@/lib/server/db';

export const dynamic = 'force-dynamic';

/**
 * One page of a traced run's session-by-session record (N997, ADR 0258), read from the
 * Research Store after Core confirms the run is theirs. Session sign-in only: the rows carry
 * Alpaca prices, so no agent tool reads them (N964).
 */
export const GET = api<{ runId: string }>(async (request, { tx, userId }, { runId }) => {
  const asked = Number(new URL(request.url).searchParams.get('page') ?? '0');
  const page = Number.isInteger(asked) && asked >= 0 && asked < 100_000 ? asked : 0;
  return Response.json(await tx((t) => listBacktestTrace(t, runId, page, researchFor({ userId }))));
});
