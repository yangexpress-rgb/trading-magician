import {
  listSimChecklistRuns,
  requestSimChecklist,
  SimChecklistRefusedError,
  type SimChecklistRun,
} from '@tm/db';
import type { SimChecklistRunDto } from '@tm/contracts';
import { api, HttpError } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

function dto(r: SimChecklistRun): SimChecklistRunDto {
  return {
    id: r.id,
    state: r.state,
    results: r.results,
    message: r.message,
    createdAt: r.createdAt.toISOString(),
    startedAt: r.startedAt?.toISOString() ?? null,
    finishedAt: r.finishedAt?.toISOString() ?? null,
  };
}

/** N965 (ADR 0247): the SIM test checklist runs on this TradeStation SIM platform. */
export const GET = api<{ brokerId: string }>(async (_request, { tx }, { brokerId }) => {
  const runs = await tx((t) => listSimChecklistRuns(t, brokerId));
  return Response.json({ runs: runs.map(dto) });
});

/**
 * Asks for a run. The worker starts it in the regular session (not in its
 * last 15 minutes) and places one-share orders on the platform's SIM account,
 * ending flat. Only a TradeStation SIM platform takes one.
 */
export const POST = api<{ brokerId: string }>(async (_request, { userId, tx }, { brokerId }) => {
  try {
    const run = await tx((t) => requestSimChecklist(t, { userId, platformId: brokerId }));
    return Response.json(dto(run));
  } catch (error) {
    if (error instanceof SimChecklistRefusedError) {
      throw new HttpError('bad_request', error.message);
    }
    throw error;
  }
});
