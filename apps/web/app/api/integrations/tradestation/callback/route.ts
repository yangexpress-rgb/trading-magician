import { receiveSignInCode, SignInError, withTenant } from '@tm/db';
import { headers } from 'next/headers';
import { auth } from '@/lib/server/auth';
import { appDb } from '@/lib/server/db';
import { serverEnv } from '@/lib/server/env';
import { logger } from '@/lib/server/log';

export const dynamic = 'force-dynamic';

/**
 * Where TradeStation sends the owner back after he signs in (N957, ADR 0240).
 * The address is registered with TradeStation for both keys. The code is
 * sealed for the worker straight away and never logged; the owner lands back
 * on Settings › Accounts, which shows how the connection went.
 */
const back = (outcome: 'signed-in' | 'failed', message?: string) => {
  const url = new URL('/settings/accounts', serverEnv().APP_URL);
  url.searchParams.set('tradestation', outcome);
  if (message) url.searchParams.set('reason', message.slice(0, 160));
  return Response.redirect(url.toString(), 303);
};

export async function GET(request: Request): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const session = await auth().api.getSession({ headers: await headers() });
  if (!session) return back('failed', 'Sign in to Trading Magician first, then start again.');
  if (query.get('error')) {
    // The owner said no, or TradeStation refused: its short error code only.
    return back('failed', 'TradeStation did not finish the sign-in. Start it again from here.');
  }
  const userId = session.user.id;
  try {
    await withTenant(appDb(), { userId }, (tx) =>
      receiveSignInCode(tx, {
        userId,
        state: query.get('state') ?? '',
        code: query.get('code') ?? '',
        publicKey: serverEnv().CREDENTIALS_PUBLIC_KEY,
        now: new Date(),
      }),
    );
  } catch (error) {
    if (error instanceof SignInError) return back('failed', error.message);
    // No query values in the log: the code is in them.
    logger().error({ err: { name: (error as Error).name } }, 'TradeStation callback failed');
    return back('failed', 'Something went wrong. Start the sign-in again.');
  }
  return back('signed-in');
}
