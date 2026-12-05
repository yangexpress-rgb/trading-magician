import { AlpacaRequestError, type AlpacaClient } from '@tm/alpaca';
import { describe, expect, it } from 'vitest';
import { alpacaUnderlyingSpot } from '../src/options/underlying-spot';

/** The live chain's underlying price (N564, N609): Alpaca's real-time SIP trade, else delayed SIP, else IEX. */
describe('the underlying spot', () => {
  const trade = { trade: { p: 672.16, t: '2026-12-03T20:42:10.123456Z' } };

  it("asks for the stock's latest trade on the real-time consolidated feed", async () => {
    const asked: { path: string; query: Record<string, unknown> }[] = [];
    const client = {
      data: async (path: string, query: Record<string, unknown>) => {
        asked.push({ path, query });
        return trade;
      },
    } as unknown as AlpacaClient;
    const got = await alpacaUnderlyingSpot(client)('QQQ');
    expect(asked).toEqual([{ path: '/v2/stocks/QQQ/trades/latest', query: { feed: 'sip' } }]);
    expect(got).toEqual({ price: 672.16, time: '2026-12-03T20:42:10.123Z', feed: 'sip' });
  });

  it('falls back to delayed SIP when the plan refuses real-time SIP', async () => {
    const client = {
      data: async (_path: string, query: Record<string, unknown>) => {
        if (query.feed === 'sip')
          throw new AlpacaRequestError(
            403,
            42210000,
            'subscription does not permit querying recent SIP data',
          );
        return trade;
      },
    } as unknown as AlpacaClient;
    expect((await alpacaUnderlyingSpot(client)('QQQ'))?.feed).toBe('delayed_sip');
  });

  it('falls back to IEX, labelled as such, when the plan refuses both SIP feeds', async () => {
    const client = {
      data: async (_path: string, query: Record<string, unknown>) => {
        if (query.feed === 'sip' || query.feed === 'delayed_sip')
          throw new AlpacaRequestError(403, 42210000, 'subscription does not permit this feed');
        return trade;
      },
    } as unknown as AlpacaClient;
    expect((await alpacaUnderlyingSpot(client)('QQQ'))?.feed).toBe('iex');
  });

  it('has no price for an empty or nonsense answer, and passes real failures on', async () => {
    const empty = { data: async () => ({ trade: null }) } as unknown as AlpacaClient;
    expect(await alpacaUnderlyingSpot(empty)('QQQ')).toBeUndefined();
    const down = {
      data: async () => {
        throw new AlpacaRequestError(500, undefined, 'internal');
      },
    } as unknown as AlpacaClient;
    await expect(alpacaUnderlyingSpot(down)('QQQ')).rejects.toThrow('internal');
  });
});
