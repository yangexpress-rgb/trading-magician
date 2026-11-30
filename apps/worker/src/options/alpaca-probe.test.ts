import type { AlpacaClient } from '@tm/alpaca';
import { describe, expect, it } from 'vitest';
import { probeUnderlying } from './alpaca-probe';

describe('Alpaca options probe (O-024)', () => {
  it('pages the chain and the contracts and counts what is filled in', async () => {
    const calls: string[] = [];
    const client = {
      data: async (path: string, q: Record<string, unknown>) => {
        calls.push(`${path}?${String(q.page_token ?? '')}`);
        return q.page_token
          ? { snapshots: { B: { latestQuote: { bp: 0, ap: 1, t: '2026-11-30T21:00:00Z' } } } }
          : {
              snapshots: {
                A: {
                  latestQuote: { bp: 1, ap: 1.1, t: '2026-11-30T20:59:00Z' },
                  dailyBar: { v: 12, t: '2026-11-30T05:00:00Z' },
                  greeks: { delta: 0.5 },
                  impliedVolatility: 0.2,
                },
              },
              next_page_token: 'p2',
            };
      },
      trading: async () => ({
        option_contracts: [
          { symbol: 'A', open_interest: '40', open_interest_date: '2026-11-27' },
          { symbol: 'B', open_interest: null, open_interest_date: null },
        ],
      }),
    } as unknown as AlpacaClient;
    const r = await probeUnderlying(client, 'SPY');
    expect(calls).toEqual(['/v1beta1/options/snapshots/SPY?', '/v1beta1/options/snapshots/SPY?p2']);
    expect(r.chain).toMatchObject({
      contracts: 2,
      pages: 2,
      withBidAndAsk: 1,
      withDailyVolumeAbove0: 1,
      withIv: 1,
    });
    expect(r.contracts).toMatchObject({
      count: 2,
      withOpenInterest: 1,
      totalOpenInterest: 40,
      openInterestDates: { '2026-11-27': 1, none: 1 },
      inChain: 2,
    });
  });
});
