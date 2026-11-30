import { listBacktestPositions } from '@tm/db';
import { api } from '@/lib/server/api';
import { researchFor } from '@/lib/server/db';

export const dynamic = 'force-dynamic';

/**
 * One page of a rules or state-machine run's position timeline (ADR 0133,
 * N452), read from the Research Store after Core confirms the run is theirs.
 */
export const GET = api<{ runId: string }>(async (request, { tx, userId }, { runId }) => {
  const asked = Number(new URL(request.url).searchParams.get('page') ?? '0');
  const page = Number.isInteger(asked) && asked >= 0 && asked < 100_000 ? asked : 0;
  return Response.json(
    await tx((t) => listBacktestPositions(t, runId, page, researchFor({ userId }))),
  );
});
