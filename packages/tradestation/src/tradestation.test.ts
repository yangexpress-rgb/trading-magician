import { describe, expect, it } from 'vitest';
import {
  accountsFor,
  authorizeUrl,
  callbackUrl,
  discoverTradeStationAccounts,
  exchangeCode,
  refreshAccess,
  TradeStationAuthError,
  TradeStationBudget,
  TradeStationBudgetFullError,
  TradeStationClient,
  TradeStationRateLimitError,
  TRADESTATION_LIVE_URL,
  TRADESTATION_SIM_URL,
  type FetchLike,
} from './index';

const now = new Date('2027-01-04T15:00:00Z');

function fakeFetch(answer: (url: string, init?: RequestInit) => Response) {
  const calls: { url: string; init?: RequestInit | undefined }[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return answer(url, init);
  };
  return { fn, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

describe('sign-in URLs', () => {
  it('sends the owner to TradeStation with the registered callback and the scopes', () => {
    const redirectUri = callbackUrl('https://web-staging-737c.up.railway.app');
    expect(redirectUri).toBe(
      'https://web-staging-737c.up.railway.app/api/integrations/tradestation/callback',
    );
    const url = new URL(authorizeUrl({ clientId: 'client-1', redirectUri, state: 'abc' }));
    expect(url.origin).toBe('https://signin.tradestation.com');
    expect(url.pathname).toBe('/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('audience')).toBe('https://api.tradestation.com');
    expect(url.searchParams.get('redirect_uri')).toBe(redirectUri);
    expect(url.searchParams.get('state')).toBe('abc');
    expect(url.searchParams.get('scope')?.split(' ')).toEqual([
      'openid',
      'offline_access',
      'MarketData',
      'ReadAccount',
      'Trade',
      'OptionSpreads',
    ]);
  });
});

describe('token exchange', () => {
  it('exchanges a code for tokens with the secret in the form body', async () => {
    const f = fakeFetch(() =>
      json({ access_token: 'at', refresh_token: 'rt', expires_in: 1200, token_type: 'Bearer' }),
    );
    const tokens = await exchangeCode(f.fn, {
      clientId: 'c',
      clientSecret: 's',
      code: 'code-1',
      redirectUri: 'https://x/cb',
      now,
    });
    expect(tokens).toEqual({
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: new Date(now.getTime() + 1_200_000),
    });
    expect(f.calls[0]?.url).toBe('https://signin.tradestation.com/oauth/token');
    const form = new URLSearchParams(String(f.calls[0]?.init?.body));
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('code-1');
    expect(form.get('client_secret')).toBe('s');
  });

  it('refreshes and keeps no refresh token when TradeStation sends none', async () => {
    const f = fakeFetch(() => json({ access_token: 'at2', expires_in: 1200 }));
    const tokens = await refreshAccess(f.fn, {
      clientId: 'c',
      clientSecret: 's',
      refreshToken: 'rt',
      now,
    });
    expect(tokens.refreshToken).toBeUndefined();
    expect(new URLSearchParams(String(f.calls[0]?.init?.body)).get('grant_type')).toBe(
      'refresh_token',
    );
  });

  it('turns a revoked refresh token into a sign-in error that holds no value', async () => {
    const f = fakeFetch(() =>
      json({ error: 'invalid_grant', error_description: 'rt-secret' }, 403),
    );
    const failed = refreshAccess(f.fn, {
      clientId: 'c',
      clientSecret: 's',
      refreshToken: 'rt',
      now,
    });
    await expect(failed).rejects.toBeInstanceOf(TradeStationAuthError);
    await expect(failed).rejects.not.toThrow(/rt-secret/);
  });
});

describe('client', () => {
  const accounts = {
    Accounts: [
      { AccountID: 'SIM1234567M', AccountType: 'Margin', Currency: 'USD', Status: 'Active' },
      { AccountID: 'SIM1234568F', AccountType: 'Futures', Currency: 'USD', Status: 'Active' },
      { AccountID: '11223344', AccountType: 'Margin', Currency: 'USD', Status: 'Active' },
      { AccountID: '11223345', AccountType: 'Cash', Currency: 'USD', Status: 'Active' },
    ],
  };

  it('calls the SIM host for a paper platform and lists only SIM stock accounts', async () => {
    const f = fakeFetch(() => json(accounts));
    const client = new TradeStationClient({
      environment: 'paper',
      accessToken: async () => 'at',
      userKey: 'u1',
      budget: new TradeStationBudget(1),
      fetch: f.fn,
    });
    const found = await discoverTradeStationAccounts(client);
    expect(f.calls[0]?.url).toBe(`${TRADESTATION_SIM_URL}/brokerage/accounts`);
    expect((f.calls[0]?.init?.headers as Record<string, string>).authorization).toBe('Bearer at');
    expect(found.map((a) => a.externalId)).toEqual(['SIM1234567M']);
    expect(found[0]?.displayId).toBe('••••567M');
  });

  it('lists no SIM account on a live platform', () => {
    expect(accountsFor('live', accounts.Accounts).map((a) => a.externalId)).toEqual([
      '11223344',
      '11223345',
    ]);
    expect(TRADESTATION_LIVE_URL).toBe('https://api.tradestation.com/v3');
  });

  it('maps 401 to a sign-in error and 429 to a rate-limit error', async () => {
    const budget = new TradeStationBudget(1);
    const unauthorized = new TradeStationClient({
      environment: 'paper',
      accessToken: async () => 'at',
      userKey: 'u1',
      budget,
      fetch: fakeFetch(() => json({}, 401)).fn,
    });
    await expect(unauthorized.get('/brokerage/accounts')).rejects.toBeInstanceOf(
      TradeStationAuthError,
    );
    const limited = new TradeStationClient({
      environment: 'paper',
      accessToken: async () => 'at',
      userKey: 'u1',
      budget,
      fetch: fakeFetch(() => json({}, 429, { 'x-ratelimit-reset': '1798000000' })).fn,
    });
    const error = await limited.get('/brokerage/accounts').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TradeStationRateLimitError);
    expect((error as TradeStationRateLimitError).resetAt).toEqual(new Date(1_798_000_000_000));
  });
});

describe('budget', () => {
  it('holds each process to its share for five minutes', () => {
    let t = 0;
    const budget = new TradeStationBudget(0.2, () => t);
    expect(budget.limitOf('brokerage')).toBe(50);
    for (let i = 0; i < 50; i += 1) budget.take('u1', 'brokerage');
    expect(() => budget.take('u1', 'brokerage')).toThrow(TradeStationBudgetFullError);
    // Another user, and another class, are counted apart.
    expect(() => budget.take('u2', 'brokerage')).not.toThrow();
    expect(() => budget.take('u1', 'quotes')).not.toThrow();
    t = 5 * 60_000 + 1;
    expect(() => budget.take('u1', 'brokerage')).not.toThrow();
  });
});
