import type { ProcessRunReport } from '@tm/backtest';
import { describe, expect, it } from 'vitest';
import { processSummary } from './process-backtest-report';

const base: ProcessRunReport = {
  engineVersion: 'process@1',
  units: 1,
  blocks: [
    { id: 'p', name: 'Block 1 (Sell put)' },
    { id: 'c', name: 'Block 2 (Sell call)' },
  ],
  sales: [],
  shareTrades: [],
  moves: [],
  decisions: [],
  endedReason: null,
  finalTracks: [{ unit: 1, blockId: 'c', ended: false, lots: 1 }],
  sharesHeld: 100,
  contractsHeld: 1,
  lapsedOrders: 0,
  notApplicable: [],
};

describe('the process back test summary (N448)', () => {
  it('says where the run finished and what it still holds', () => {
    expect(processSummary(base)).toBe(
      'The run finished on Block 2 (Sell call), with 100 shares held and 1 contract position still open.',
    );
  });

  it('names each unit, and the orders that lapsed', () => {
    expect(
      processSummary({
        ...base,
        units: 2,
        finalTracks: [
          { unit: 1, blockId: 'p', ended: true, lots: 0 },
          { unit: 2, blockId: 'c', ended: false, lots: 1 },
        ],
        sharesHeld: 0,
        contractsHeld: 0,
        lapsedOrders: 2,
      }),
    ).toBe(
      'Unit 1 ended at Block 1 (Sell put); unit 2 on Block 2 (Sell call). 2 orders lapsed waiting for a contract to trade.',
    );
  });
});
