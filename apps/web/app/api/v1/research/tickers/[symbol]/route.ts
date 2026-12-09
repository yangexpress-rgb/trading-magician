import type { TickerDto } from '@tm/contracts';
import {
  instrumentForSymbol,
  IntegrationError,
  normalizeSymbol,
  usableFundamentalsFeed,
} from '@tm/db';
import { api } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/** What the ticker pop-up needs first (N659): the registered instrument and the company feed. */
export const GET = api<{ symbol: string }>(async (_request, { tx }, { symbol }) => {
  const s = normalizeSymbol(decodeURIComponent(symbol).replace(/-/g, '.'));
  if (!s) throw new IntegrationError('bad_request', 'That is not a US ticker');
  const body = await tx(async (t): Promise<TickerDto> => {
    const [instrument, feed] = await Promise.all([
      instrumentForSymbol(t, s),
      usableFundamentalsFeed(t),
    ]);
    return { symbol: s, instrument: instrument ?? null, companyFeed: feed?.name ?? null };
  });
  return Response.json(body);
});
