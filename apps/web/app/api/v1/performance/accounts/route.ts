import { accountMonitorQuery } from '@tm/contracts';
import { accountMonitor } from '@tm/db';
import { api, readQuery } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/** The Accounts section on Performance (N468, ADR 0139): one card per broker account. */
export const GET = api(async (request, { tx }) => {
  const q = readQuery(request, accountMonitorQuery);
  return Response.json(
    await tx((t) => accountMonitor(t, { mode: q.mode, accountId: q.accountId })),
  );
});
