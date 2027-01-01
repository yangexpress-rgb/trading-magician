import { startMassTestRequest } from '@tm/contracts';
import { api, readJson } from '@/lib/server/api';
import { queueMassTest } from '@/lib/server/backtest-start';

export const dynamic = 'force-dynamic';

type Params = { id: string };

/** N995 (ADR 0257): queues a Mass Test set of the current draft; the worker picks each run up. */
export const POST = api<Params>(async (request, { tx, userId }, { id }) => {
  const asked = await readJson(request, startMassTestRequest);
  return Response.json(await tx((t) => queueMassTest(t, userId, id, asked)), { status: 202 });
});
