import { AlpacaClient, AlpacaRequestBudget } from '@tm/alpaca';
import { describe, expect, it } from 'vitest';
import { startAppKeyReload, type OptionsAlpacaKey } from './app-key';

/** N826: the app key follows the stored key without a restart. */

const key = (keyId: string): OptionsAlpacaKey => ({
  keyId,
  secretKey: `${keyId}-secret`,
  source: 'admin_feed',
});

describe('app key reload (N826)', () => {
  it('uses a replaced stored key from the next request, and says so once', async () => {
    let stored: OptionsAlpacaKey | undefined = key('AAAAHNEG');
    const lines: object[] = [];
    const holder = startAppKeyReload({
      initial: stored,
      resolve: async () => stored,
      logger: { info: (o) => lines.push(o), warn: () => {} },
      everyMs: 3_600_000,
    });
    const sent: string[] = [];
    const budget = new AlpacaRequestBudget();
    const client = new AlpacaClient({
      credentials: () => holder.current(),
      budget,
      allowLocal: true,
      dataUrl: 'http://localhost:2',
      tradingUrl: 'http://localhost:1',
      fetch: async (_url, init) => {
        sent.push(String((init.headers as Record<string, string>)['APCA-API-KEY-ID']));
        return new Response(sent.length === 1 ? '{"message":"forbidden"}' : '{}', {
          status: sent.length === 1 ? 401 : 200,
        });
      },
    });
    await expect(client.data('/v2/stocks/bars')).rejects.toThrow();
    expect(await holder.check()).toBe(false);
    stored = key('BBBB2VQN');
    expect(await holder.check()).toBe(true);
    await client.data('/v2/stocks/bars');
    expect(sent).toEqual(['AAAAHNEG', 'BBBB2VQN']);
    expect(lines).toEqual([{ from: 'HNEG', to: '2VQN', source: 'admin_feed' }]);
    // The refused request is counted against the old key (N826's warning reads this).
    const traffic = budget.drainTraffic();
    expect(traffic.find((t) => t.key === 'HNEG')).toMatchObject({ requests: 1, refused: 1 });
    expect(traffic.find((t) => t.key === '2VQN')).toMatchObject({ requests: 1, refused: 0 });
    // A lookup that finds nothing keeps the key in use.
    stored = undefined;
    expect(await holder.check()).toBe(false);
    expect(holder.current().keyId).toBe('BBBB2VQN');
    holder.stop();
  });
});
