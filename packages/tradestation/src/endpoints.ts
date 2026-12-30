/**
 * TradeStation's hosts (ADR 0240). SIM and live share one sign-in host and one
 * key, but answer on different API hosts: the platform's environment alone
 * decides which one is called, as it does for Alpaca (ADR 0109).
 */

export const TRADESTATION_SIGNIN_URL = 'https://signin.tradestation.com';
export const TRADESTATION_SIM_URL = 'https://sim-api.tradestation.com/v3';
export const TRADESTATION_LIVE_URL = 'https://api.tradestation.com/v3';
/** The audience every TradeStation token is issued for, SIM included. */
export const TRADESTATION_AUDIENCE = 'https://api.tradestation.com';

/**
 * What the app asks to do. openid is always required and offline_access gives
 * the refresh token; MarketData, ReadAccount, Trade and OptionSpreads are the
 * scopes a key has by default.
 */
export const TRADESTATION_SCOPES = [
  'openid',
  'offline_access',
  'MarketData',
  'ReadAccount',
  'Trade',
  'OptionSpreads',
] as const;

/** The callback path registered with TradeStation for both keys. */
export const TRADESTATION_CALLBACK_PATH = '/api/integrations/tradestation/callback';

export type TradeStationEnvironment = 'paper' | 'live';

export function apiBaseFor(environment: TradeStationEnvironment): string {
  return environment === 'live' ? TRADESTATION_LIVE_URL : TRADESTATION_SIM_URL;
}

export function callbackUrl(appUrl: string): string {
  return new URL(TRADESTATION_CALLBACK_PATH, appUrl).toString();
}

/** The page the owner is sent to, to sign in at TradeStation himself. */
export function authorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL('/authorize', TRADESTATION_SIGNIN_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('audience', TRADESTATION_AUDIENCE);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('state', input.state);
  url.searchParams.set('scope', TRADESTATION_SCOPES.join(' '));
  return url.toString();
}
