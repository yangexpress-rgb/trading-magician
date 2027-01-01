import { cancelMassTest } from '@tm/db';
import { api } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/** N995: stops a Mass Test set's runs that have not finished. */
export const POST = api<{ id: string }>(async (_request, { tx, userId }, { id }) =>
  Response.json({ runs: await tx((t) => cancelMassTest(t, userId, id)) }),
);
