import { describe, expect, it } from 'vitest';
import type { AlpacaClient } from './client';
import { fetchOptionBars, isRequestableOptionSymbol } from './options';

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
