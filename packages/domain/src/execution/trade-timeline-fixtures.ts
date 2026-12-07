import type { TradeIntentRecord, TradeRecords } from './trade-timeline';

/**
 * Options execution clarity brief v0.1 §5: S00085-ED's cycle 1 on Mon Dec 7,
 * 2026, as staging stored it (times UTC; 15:00Z is 10:00 AM in New York).
 */
export const S00085_CYCLE = 'ffcb1a42';
const base: Omit<TradeIntentRecord, 'id' | 'createdAt' | 'legLabel' | 'direction' | 'symbol'> = {
  cycleId: S00085_CYCLE,
  runtimeId: '228395c2',
  submittedAt: null,
  filledAt: null,
  terminalAt: null,
  phase: 'entry',
  quantity: '1',
  limitPrice: null,
  averagePrice: null,
  filledQuantity: '0',
  state: 'rejected',
  reason: null,
  riskCode: null,
  riskText: null,
  detail: null,
  groupId: null,
  source: 'strategy',
  closeReason: null,
  multiplier: '100',
};
export const S00085_REFUSAL =
  "The order for the EEM 57 put, expiring Fri Jan 8 wasn't sent because its spread was 152.9% of the mid (the limit is 30%)";
const combo = (sell: string) => ({
  legs: [`Sell 1 EEM ${sell} put, expiring Fri Jan 8`, 'Buy 1 EEM 55 put, expiring Fri Jan 8'],
  path: 'combo' as const,
  sets: '1',
});

export const S00085_DEC7: TradeRecords = {
  intents: [
    {
      ...base,
      id: 'e89deba1',
      createdAt: '2026-12-07T15:00:11.887Z',
      terminalAt: '2026-12-07T15:00:12.566Z',
      legLabel: 'Buy put',
      direction: 'buy',
      symbol: 'EEM',
      multiplier: '1',
      reason: 'Risk check failed: option_deferred',
      riskCode: 'option_deferred',
      riskText:
        "The app's options request budget had no room this minute, so the decision goes again on the next pass",
    },
    {
      ...base,
      id: 'c82edc8f',
      createdAt: '2026-12-07T15:01:14.914Z',
      legLabel: 'Sell put',
      direction: 'sell',
      symbol: 'EEM270108P00057000',
      riskCode: 'option_spread_wide',
      riskText: S00085_REFUSAL,
      detail: {
        underlying: 'EEM',
        contract: 'EEM270108P00057000',
        words: 'EEM 57 put, expiring Fri Jan 8',
        quote: { bid: '0.48', ask: '3.6', at: '2026-12-07T15:01:13Z', ageSec: 2 },
        combo: { ...combo('57'), unpriced: 'Sell 1 EEM 57 put, expiring Fri Jan 8' },
      },
    },
    {
      ...base,
      id: '0b9be8bc',
      createdAt: '2026-12-07T15:01:14.914Z',
      legLabel: 'Buy put',
      direction: 'buy',
      symbol: 'EEM270108P00055000',
      limitPrice: '1.14',
      riskCode: 'option_spread_wide',
      riskText: S00085_REFUSAL,
      detail: {
        underlying: 'EEM',
        contract: 'EEM270108P00055000',
        words: 'EEM 55 put, expiring Fri Jan 8',
        quote: { bid: '0.88', ask: '1.39', at: '2026-12-07T15:01:12Z', ageSec: 3 },
        combo: combo('57'),
      },
    },
    ...(['sell', 'buy'] as const).map((direction): TradeIntentRecord => ({
      ...base,
      id: direction === 'sell' ? 'c17efc6c' : '66336d20',
      createdAt: '2026-12-07T15:30:07.854Z',
      submittedAt: direction === 'sell' ? '2026-12-07T15:30:08.152Z' : '2026-12-07T15:30:08.167Z',
      filledAt: '2026-12-07T15:34:46.679Z',
      terminalAt: '2026-12-07T15:34:46.679Z',
      legLabel: direction === 'sell' ? 'Sell put' : 'Buy put',
      direction,
      symbol: direction === 'sell' ? 'EEM270108P00058000' : 'EEM270108P00055000',
      limitPrice: direction === 'sell' ? '2.16' : '1.12',
      averagePrice: direction === 'sell' ? '1.99' : '1.28',
      filledQuantity: '1',
      state: 'filled',
      groupId: 'tm1-cd51df6c',
      detail: {
        underlying: 'EEM',
        contract: direction === 'sell' ? 'EEM270108P00058000' : 'EEM270108P00055000',
        words: `EEM ${direction === 'sell' ? 58 : 55} put, expiring Fri Jan 8`,
        net: { mid: '-1.04', floor: '0.6', width: '3', pct: 20 },
        combo: { ...combo('58'), netLimit: '-1.04', maxLoss: '196.00' },
        ...(direction === 'sell'
          ? {
              swap: {
                targetStrike: '57',
                chosenStrike: '58',
                targetContract: 'EEM270108P00057000',
                why: 'The EEM 57 put, expiring Fri Jan 8 failed the quote check (its spread was 149.51% of the mid, the limit is 30%); the 58 strike nearby passed (a whole-dollar strike, open interest 14)',
              },
            }
          : {}),
      },
    })),
  ],
  reprices: [
    ['c17efc6c', '2026-12-07T15:31:40.903Z', 1, '-0.93'],
    ['66336d20', '2026-12-07T15:31:40.950Z', 1, '-0.93'],
    ['c17efc6c', '2026-12-07T15:33:12.815Z', 2, '-0.82'],
    ['66336d20', '2026-12-07T15:33:12.900Z', 2, '-0.82'],
    ['c17efc6c', '2026-12-07T15:34:46.467Z', 3, '-0.71'],
    ['66336d20', '2026-12-07T15:34:46.500Z', 3, '-0.71'],
  ].map(([intentId, at, step, netLimit]) => ({
    intentId: intentId as string,
    at: at as string,
    step: step as number,
    steps: 4,
    netLimit: netLimit as string,
    limitPrice: null,
  })),
  fills: [
    {
      intentId: 'c17efc6c',
      price: '1.99',
      quantity: '1',
      kind: 'trade',
      filledAt: '2026-12-07T15:34:46.679Z',
    },
    {
      intentId: '66336d20',
      price: '1.28',
      quantity: '1',
      kind: 'trade',
      filledAt: '2026-12-07T15:34:46.679Z',
    },
  ],
};
