import { createNewsReportRequest } from '@tm/contracts';
import { requestNewsReport } from '@tm/db';
import { api, readJson } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/** Asks the worker for a ticker's latest news (N659, ADR 0180). */
export const POST = api(async (request, { userId, tx }) => {
  const body = await readJson(request, createNewsReportRequest);
  return Response.json(
    await tx((t) => requestNewsReport(t, { userId, symbol: body.symbol, fresh: body.fresh })),
    { status: 202 },
  );
});
