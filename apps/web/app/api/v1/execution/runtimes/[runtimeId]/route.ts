import { eq, schema } from '@tm/db';
import { api, errorResponse } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Which strategy a run belongs to (Execution brief v0.3 §3.3): a link or drill-in
 * that names a run shows its strategy too, even for a stopped run the
 * Strategies tab does not list. Read-only.
 */
export const GET = api<{ runtimeId: string }>(async (_request, { tx }, { runtimeId }) => {
  if (!UUID.test(runtimeId)) return errorResponse('not_found', 'Run not found');
  const [run] = await tx((t) =>
    t
      .select({
        id: schema.strategyRuntimes.id,
        strategyId: schema.strategyRuntimes.strategyId,
        strategyName: schema.strategies.name,
        strategyNumber: schema.strategies.labNumber,
      })
      .from(schema.strategyRuntimes)
      .leftJoin(schema.strategies, eq(schema.strategies.id, schema.strategyRuntimes.strategyId))
      .where(eq(schema.strategyRuntimes.id, runtimeId))
      .limit(1),
  );
  if (!run) return errorResponse('not_found', 'Run not found');
  return Response.json(run);
});
