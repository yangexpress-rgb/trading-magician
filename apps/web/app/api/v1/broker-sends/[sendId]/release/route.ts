import { releaseHeldSend } from '@tm/db';
import { z } from 'zod';
import { api, readJson } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

const Body = z.object({
  outcome: z.enum(['placed', 'not_placed']),
  brokerOrderId: z.string().trim().max(40).optional(),
});

/**
 * N960 (ADR 0243): the owner settles a TradeStation order whose answer was
 * lost, after looking at TradeStation: it was placed (with its order number),
 * or it was not and may go again. Until then the account's runs stay paused.
 */
export const POST = api<{ sendId: string }>(async (request, { userId, tx }, { sendId }) => {
  const body = await readJson(request, Body);
  await tx((t) =>
    releaseHeldSend(t, {
      userId,
      sendId,
      outcome: body.outcome,
      brokerOrderId: body.brokerOrderId,
      now: new Date(),
    }),
  );
  return Response.json({ ok: true });
});
