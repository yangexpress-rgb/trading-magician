import { describe, expect, it } from 'vitest';
import type { AlpacaClient } from './client';
import { regularSession } from '@tm/domain';
import { fetchOptionBars, fetchOptionOpeningVwap, isRequestableOptionSymbol } from './options';

describe('option symbols Alpaca accepts (N639)', () => {
  it('takes standard OCC symbols and refuses a root with a digit', () => {
    expect(isRequestableOptionSymbol('SPY250117P00370000')).toBe(true);
    expect(isRequestableOptionSymbol('BRKB250117C00400000')).toBe(true);
    expect(isRequestableOptionSymbol('1SPY250117P00370010')).toBe(false);
  });

  it('fetchOptionBars leaves such symbols out of the request', async () => {
    const asked: string[] = [];
    const client = {
      data: async (_path: string, q: { symbols: string }) => {
        asked.push(q.symbols);
        return {
          bars: {
            SPY250117P00370000: [{ t: '2025-01-02T05:00:00Z', o: 1, h: 1, l: 1, c: 1, v: 1 }],
          },
        };
      },
    } as unknown as AlpacaClient;
    const got = await fetchOptionBars(
      client,
      ['1SPY250117P00370010', 'SPY250117P00370000'],
      '2025-01-01',
      '2025-01-17',
    );
    expect(asked).toEqual(['SPY250117P00370000']);
    expect([...got.keys()]).toEqual(['SPY250117P00370000']);
  });

  it('fetchOptionBars makes no request when nothing is left', async () => {
    let calls = 0;
    const client = { data: async () => (calls++, { bars: {} }) } as unknown as AlpacaClient;
    await fetchOptionBars(client, ['1SPY250117P00370010'], '2025-01-01', '2025-01-17');
    expect(calls).toBe(0);
  });
});

describe('first 30 minutes of option trades (N664)', () => {
  it("keeps the VWAP of the bar that starts at each day's open", async () => {
    const asked: Record<string, unknown>[] = [];
    const client = {
      data: async (_path: string, q: Record<string, unknown>) => {
        asked.push(q);
        return {
          bars: {
            SPY250117P00370000: [
              // 2025-01-02 opens 14:30Z: kept. The 15:00Z bar and a bar with no VWAP are not.
              { t: '2025-01-02T14:30:00Z', o: 1, h: 1, l: 1, c: 1, v: 30, n: 3, vw: 1.05 },
              { t: '2025-01-02T15:00:00Z', o: 2, h: 2, l: 2, c: 2, v: 5, n: 1, vw: 2 },
              { t: '2025-01-03T14:30:00Z', o: 1, h: 1, l: 1, c: 1, v: 0, n: 0 },
            ],
          },
        };
      },
    } as unknown as AlpacaClient;
    const got = await fetchOptionOpeningVwap(
      client,
      ['SPY250117P00370000'],
      '2025-01-02',
      '2025-01-03',
      (d) => regularSession(d)?.open,
    );
    expect(asked[0]).toMatchObject({ timeframe: '30Min' });
    expect([...(got.get('SPY250117P00370000') ?? [])]).toEqual([['2025-01-02', 1.05]]);
  });
});
