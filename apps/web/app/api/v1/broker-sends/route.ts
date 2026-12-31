import { heldSends, HELD_SEND_AFTER_MS } from '@tm/db';
import { api } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/** N960: TradeStation orders whose answer was lost, for the owner to settle. */
export const GET = api(async (_request, { tx }) => {
  const rows = await tx((t) => heldSends(t, new Date(Date.now() - HELD_SEND_AFTER_MS)));
  return Response.json({
    held: rows.map((r) => ({
      id: r.id,
      account: r.accountNickname,
      symbol: r.symbol,
      side: r.side,
      quantity: r.quantity,
      createdAt: r.createdAt.toISOString(),
    })),
  });
});
