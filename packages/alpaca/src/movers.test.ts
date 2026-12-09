import { describe, expect, it } from 'vitest';
import { fetchMostActives, fetchMovers } from './movers';

/** Alpaca's screener lists (N665, ADR 0181). */

function client(body: unknown) {
  const asked: { path: string; query: unknown }[] = [];
  return {
    asked,
    data: async <T>(path: string, query: unknown) => {
      asked.push({ path, query });
      return body as T;
    },
  };
}

describe('Alpaca screener lists', () => {
  it('reads the most active stocks by volume', async () => {
    const c = client({
      most_actives: [
        { symbol: 'NVDA', volume: 120_000_000, trade_count: 900_000 },
        { symbol: '', volume: 1 },
        null,
      ],
      last_updated: '2026-12-09T15:30:00Z',
    });
    const list = await fetchMostActives(c, 'volume', 500);
    expect(c.asked[0]).toEqual({
      path: '/v1beta1/screener/stocks/most-actives',
      query: { by: 'volume', top: 100 },
    });
    expect(list).toEqual({
      kind: 'most_active_volume',
      rows: [{ symbol: 'NVDA', volume: 120_000_000, trades: 900_000 }],
      lastUpdated: '2026-12-09T15:30:00Z',
    });
  });

  it('reads gainers and losers', async () => {
    const c = client({
      gainers: [{ symbol: 'ABC', price: 12.5, change: 2.5, percent_change: 25 }],
      losers: [{ symbol: 'XYZ', price: 8, change: -2, percent_change: -20 }],
      market_type: 'stocks',
      last_updated: '2026-12-09T15:30:00Z',
    });
    const [g, l] = await fetchMovers(c, 20);
    expect(c.asked[0]!.query).toEqual({ top: 20 });
    expect(g.rows).toEqual([{ symbol: 'ABC', price: 12.5, change: 2.5, percentChange: 25 }]);
    expect(l.kind).toBe('losers');
    expect(l.rows[0]!.percentChange).toBe(-20);
  });

  it('copes with an empty answer', async () => {
    const [g, l] = await fetchMovers(client({}));
    expect(g.rows).toEqual([]);
    expect(l.lastUpdated).toBeNull();
  });
});
