import { seriesKey, type LoadedData } from '@tm/backtest';
import { newWheelDefinition, regularSession, tradingDays, type Bar } from '@tm/domain';
import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import {
  loadContractLists,
  simulateProcessWithOptions,
  type OptionsHistory,
} from './backtest-data';

/**
 * The worker's side of a process back test (ADR 0132): the contract list
 * read for the underlying's split-adjusted series, and each contract's bars
 * fetched only when the engine picks it.
 */

const SPY = '00000000-0000-4000-8000-0000000000f1';
const days = tradingDays('2024-03-01', '2024-04-30');
const bar = (d: string, v: number): Bar => {
  const s = regularSession(d);
  if (!s) throw new Error(d);
  const x = new Decimal(v);
  return { start: s.open, end: s.close, open: x, high: x, low: x, close: x, volume: x };
};

describe('a Wheel back test through the worker', () => {
  it('lists contracts on the split-adjusted series and fetches bars as the engine picks', async () => {
    const def = newWheelDefinition({ underlyingId: SPY, accountId: 'acct' });
    def.entry.orders = def.entry.orders.map((o) => ({
      ...o,
      option: {
        ...o.option!,
        strikeRule: { type: 'atm' },
        expiryRule: { targetDte: 30, minDte: 1 },
      },
    }));
    const series = new Map([
      [
        seriesKey({
          instrumentId: SPY,
          interval: '1d',
          adjustment: 'split_only',
          session: 'regular',
        }),
        days.map((d) => bar(d, 500)),
      ],
    ]);
    const data: LoadedData = { series, dataVersions: ['test@1'], warnings: [] };
    const asked: string[][] = [];
    const history: OptionsHistory = {
      contracts: async () => [
        { symbol: 'SPY240405P00500000', expiry: '2024-04-05', right: 'put', strike: 500 },
        { symbol: 'SPY240405C00500000', expiry: '2024-04-05', right: 'call', strike: 500 },
      ],
      bars: async (symbols) => {
        asked.push([...symbols]);
        return new Map(
          symbols.map((s) => [
            s,
            days.slice(0, 26).map((d) => ({
              t: `${d}T04:00:00Z`,
              o: 5,
              h: 5,
              l: 5,
              c: 5,
              v: 10,
            })),
          ]),
        );
      },
    };
    const instruments = new Map([[SPY, { symbol: 'SPY', assetClass: 'etf', lotSize: '1' }]]);
    const inputs = {
      from: '2024-03-01',
      to: '2024-04-30',
      interval: '1d' as const,
      adjustment: 'split_and_dividend' as const,
      slippageBps: '0',
      maxVolumePct: '10',
      borrowRatePct: '1',
      commissionMin: '0',
      initialCapital: '100000',
      commissionPerShare: '0',
    };
    const contracts = await loadContractLists(def, instruments, data, inputs, history);
    expect(contracts.get(SPY)).toHaveLength(2);
    let beforeLoads = 0;
    const result = await simulateProcessWithOptions(
      { definition: def, instruments, inputs, data },
      contracts,
      history,
      async () => {
        beforeLoads++;
      },
    );
    // Each fetch first lets the run keep its lease.
    expect(beforeLoads).toBe(asked.length);
    // The put at the money is sold at the open after the first close (5 less 5% slippage) and expires.
    // The pick's fetch brings the same expiry's strikes near the price along (the call too).
    expect(asked[0]).toEqual(['SPY240405P00500000', 'SPY240405C00500000']);
    expect(result.process?.sales[0]).toMatchObject({
      symbol: 'SPY240405P00500000',
      side: 'sold',
      openPrice: '4.75',
      outcome: 'expired',
    });
    expect(result.engineVersion).toBe('process@1');
  });
});
