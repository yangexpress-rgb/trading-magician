import { startSignIn } from '@tm/db';
import { authorizeUrl, callbackUrl } from '@tm/tradestation';
import { api } from '@/lib/server/api';
import { serverEnv } from '@/lib/server/env';

export const dynamic = 'force-dynamic';

/**
 * Starts the owner's own sign-in at TradeStation (N957, ADR 0240): the page
 * goes to the returned address, and TradeStation sends the owner back to the
 * callback. Nothing secret is in the address: the client id is public and the
 * state is kept only as a hash.
 */
export const POST = api<{ brokerId: string }>(async (_request, { userId, tx }, { brokerId }) => {
  const redirectUri = callbackUrl(serverEnv().APP_URL);
  const start = await tx((t) =>
    startSignIn(t, { userId, platformId: brokerId, redirectUri, now: new Date() }),
  );
  return Response.json({
    url: authorizeUrl({ clientId: start.clientId, redirectUri, state: start.state }),
  });
});
