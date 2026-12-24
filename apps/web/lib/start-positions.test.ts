import type { PositionDto } from '@tm/contracts';
import { describe, expect, it } from 'vitest';
import { startPositions } from './start-positions';

const pos = (over: Partial<PositionDto>): PositionDto =>
  ({
    runtimeId: 'r1',
    versionId: 'v1',
    category: 'stock_etf',
    runtimeStatus: 'stopped',
    strategyId: 's42',
    strategyName: 'S42',
    strategyNumber: 'S00042-ED',
    instrumentId: 'qqq',
    symbol: 'QQQ',
    accountId: 'a1',
    accountName: 'Alpaca paper ••••4BD4',
    accountMode: 'paper',
    quantity: '38',
    averageCost: '640',
    lastFillPrice: '640',
    lastFillAt: '2026-11-30T15:00:00Z',
    lastPrice: null,
    lastPriceAt: null,
    lastPriceStale: false,
    multiplier: '1',
    marketValue: null,
    unrealized: null,
    unrealizedPct: null,
    closing: false,
    lastClose: null,
    ...over,
  }) as PositionDto;

describe('Start dialog: positions of earlier runs (N477)', () => {
  it('says nothing is held when nothing is', () => {
    expect(startPositions([pos({ strategyId: 'other' })], 's42')).toEqual({
      summary: 'None',
      notice: null,
    });
  });

  it('names the earlier run and says plainly the new run will not manage it (S00042, Dec 1)', () => {
    const r = startPositions([pos({})], 's42');
    expect(r.summary).toBe('QQQ long 38 (an earlier, stopped run on Alpaca paper ••••4BD4)');
    expect(r.notice).toMatch(/^The new run will not manage this position: QQQ long 38\./);
    expect(r.notice).toMatch(/Close it by hand from Orders › Positions/);
  });

  it('warns only about a stopped run: a running run on another account still manages its own', () => {
    const r = startPositions([pos({ runtimeStatus: 'running', accountName: 'Other' })], 's42');
    expect(r.summary).toBe('QQQ long 38 (its running run on Other)');
    expect(r.notice).toBeNull();
  });

  it('lists several holdings', () => {
    const r = startPositions(
      [pos({}), pos({ symbol: 'TLT', quantity: '306' }), pos({ symbol: 'SVXY', quantity: '-5' })],
      's42',
    );
    expect(r.notice).toMatch(/these positions: QQQ long 38, TLT long 306 and SVXY short 5\./);
  });
});
