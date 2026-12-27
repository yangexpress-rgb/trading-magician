import { describe, expect, it } from 'vitest';
import type { AlpacaClient } from './client';
import { regularSession } from '@tm/domain';
import {
  fetchOptionBars,
  fetchOptionContracts,
  fetchOptionOpeningVwap,
  isRequestableOptionSymbol,
  ownContracts,
} from './options';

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

describe('a ticker another company had before (N918)', () => {
  const days = { expirationGte: '2024-09-01', expirationLte: '2025-12-31' };
  it('gives Paramount its own contracts and the present PARA only later ones', () => {
    expect(ownContracts({ underlying: 'PARA.2025', ...days, strikeGte: 5 })).toEqual({
      underlying: 'PARA',
      expirationGte: '2024-09-01',
      expirationLte: '2025-08-06',
      strikeGte: 5,
    });
    expect(ownContracts({ underlying: 'PARA', ...days })).toEqual({
      underlying: 'PARA',
      expirationGte: '2025-08-07',
      expirationLte: '2025-12-31',
    });
    // Tickers whose earlier owner left before the first option bar are asked for as they are.
    for (const underlying of ['SPY', 'SNDK', 'DD'])
      expect(ownContracts({ underlying, ...days })).toEqual({ underlying, ...days });
  });

  it('asks for nothing when no contract of the days is the company’s', async () => {
    const client = {
      trading: async () => Promise.reject(new Error('asked')),
    } as unknown as AlpacaClient;
    const early = { expirationGte: '2024-09-01', expirationLte: '2024-12-31' };
    expect(await fetchOptionContracts(client, { underlying: 'PARA', ...early })).toEqual([]);
  });
});
