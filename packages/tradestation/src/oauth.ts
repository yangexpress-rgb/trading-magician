import { TRADESTATION_SIGNIN_URL } from './endpoints';
import { TradeStationAuthError, TradeStationRequestError } from './errors';

/**
 * The authorization-code sign-in (ADR 0240). The code and the refresh token
 * are exchanged here, in the worker, with the key's secret; the web app never
 * sees either in the clear. Nothing in this file logs a value.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface TokenSet {
  accessToken: string;
  /** When the access token stops working (TradeStation gives 20 minutes). */
  expiresAt: Date;
  /** Present on the first exchange, and on a refresh when rotation is on. */
  refreshToken?: string | undefined;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
}

async function tokenRequest(
  fetchFn: FetchLike,
  form: Record<string, string>,
  now: Date,
): Promise<TokenSet> {
  const response = await fetchFn(`${TRADESTATION_SIGNIN_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
  });
  let body: TokenResponse = {};
  try {
    body = (await response.json()) as TokenResponse;
  } catch {
    // An empty or HTML answer: the status decides below.
  }
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    // invalid_grant: the code was used or expired, or the refresh token was revoked.
    throw new TradeStationAuthError(
      body.error === 'invalid_grant'
        ? 'TradeStation no longer accepts this sign-in. Sign in with TradeStation again.'
        : 'TradeStation refused the sign-in',
    );
  }
  if (!response.ok || !body.access_token) {
    throw new TradeStationRequestError(response.status, 'TradeStation sign-in did not answer');
  }
  const seconds =
    typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 1200;
  return {
    accessToken: body.access_token,
    expiresAt: new Date(now.getTime() + seconds * 1000),
    refreshToken: body.refresh_token || undefined,
  };
}

export function exchangeCode(
  fetchFn: FetchLike,
  input: { clientId: string; clientSecret: string; code: string; redirectUri: string; now: Date },
): Promise<TokenSet> {
  return tokenRequest(
    fetchFn,
    {
      grant_type: 'authorization_code',
      client_id: input.clientId,
      client_secret: input.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
    },
    input.now,
  );
}

export function refreshAccess(
  fetchFn: FetchLike,
  input: { clientId: string; clientSecret: string; refreshToken: string; now: Date },
): Promise<TokenSet> {
  return tokenRequest(
    fetchFn,
    {
      grant_type: 'refresh_token',
      client_id: input.clientId,
      client_secret: input.clientSecret,
      refresh_token: input.refreshToken,
    },
    input.now,
  );
}
