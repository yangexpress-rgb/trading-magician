import { ruleSettings } from '@tm/db';
import { api } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/** Settings › Errors and notifications (brief v0.2 §3; N612): rules and built-ins. */
export const GET = api(async (_request, { tx, userId }) =>
  Response.json(await tx((t) => ruleSettings(t, userId))),
);
