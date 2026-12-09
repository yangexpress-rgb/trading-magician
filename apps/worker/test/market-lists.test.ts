import { getScanState, loadMarketLists } from '@tm/db';
import { createTestDatabase, type TestDatabase } from '@tm/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMarketListPass } from '../src/market-lists/job';

/**
 * Alpaca's screener lists (N661, ADR 0181): read in the session and stored
 * for everyone; nothing outside it; a failure keeps the last lists.
 */

let t: TestDatabase;
let clock = new Date('2026-12-08T16:00:00Z'); // Tuesday 11:00 New York
let fail = false;
const asked: string[] = [];
const fetch = async (url: string) => {
  asked.push(new URL(url).pathname);
  if (fail) return new Response('down', { status: 500 });
  const path = new URL(url).pathname;
  const body = path.endsWith('most-actives')
    ? {
        most_actives: [{ symbol: 'NVDA', volume: 100, trade_count: 10 }],
        last_updated: '2026-12-08T15:59:00Z',
      }
    : {
        gainers: [{ symbol: 'UP', price: 10, change: 1, percent_change: 11.1 }],
        losers: [{ symbol: 'DN', price: 9, change: -1, percent_change: -10 }],
        last_updated: '2026-12-08T15:59:30Z',
      };
  return new Response(JSON.stringify(body), { status: 200 });
};
const opts = () => ({
  db: t.worker.db,
  credentials: { keyId: 'KEYKEYKEY', secretKey: 'SECRETSECRET' },
  fetch,
  fake: { tradingUrl: 'http://localhost:1', dataUrl: 'http://localhost:2' },
  logger: { info: () => undefined, warn: () => undefined },
  now: () => clock,
});

beforeAll(async () => {
  t = await createTestDatabase();
}, 60_000);

afterAll(async () => {
  await t?.drop();
});

describe('market lists', () => {
  it('stores all four lists in the session', async () => {
    expect(await runMarketListPass(opts())).toBe(4);
    expect(asked).toEqual([
      '/v1beta1/screener/stocks/most-actives',
      '/v1beta1/screener/stocks/most-actives',
      '/v1beta1/screener/stocks/movers',
    ]);
    const lists = new Map((await loadMarketLists(t.app.db)).map((l) => [l.kind, l]));
    expect([...lists.keys()].sort()).toEqual([
      'gainers',
      'losers',
      'most_active_trades',
      'most_active_volume',
    ]);
    expect(lists.get('gainers')!.rows).toEqual([
      { symbol: 'UP', price: 10, change: 1, percentChange: 11.1 },
    ]);
    expect(lists.get('most_active_volume')!.asOf?.toISOString()).toBe('2026-12-08T15:59:00.000Z');
    expect((await getScanState(t.app.db, 'market_lists'))?.status).toBe('done');
  });

  it('asks nothing outside the session', async () => {
    asked.length = 0;
    clock = new Date('2026-12-08T22:00:00Z'); // 17:00 New York
    expect(await runMarketListPass(opts())).toBe(0);
    clock = new Date('2026-12-06T16:00:00Z'); // Sunday
    expect(await runMarketListPass(opts())).toBe(0);
    expect(asked).toEqual([]);
  });

  it('keeps the last lists when Alpaca fails, and records the error', async () => {
    clock = new Date('2026-12-08T16:05:00Z');
    fail = true;
    expect(await runMarketListPass(opts())).toBe(0);
    expect((await loadMarketLists(t.app.db)).length).toBe(4);
    const state = await getScanState(t.app.db, 'market_lists');
    expect(state?.status).toBe('failed');
    expect(state?.lastError).toMatch(/most active by volume/);
    fail = false;
  });
});
