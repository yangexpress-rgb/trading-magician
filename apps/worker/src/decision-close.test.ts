import Decimal from 'decimal.js';
import { dailyClose, type SeriesResolver } from '@tm/domain';
import { describe, expect, it, vi } from 'vitest';
import { decisionCloseOf } from './decision-close';

const XYL = '189a4c15-88cb-49ec-87bd-4b9b6bb84804';
// Wednesday 2026-12-16: the session closed at 21:00Z (4:00 PM ET).
const CLOSE = Date.parse('2026-12-16T21:00:00Z');

function ctxAt(iso: string, getBars = vi.fn()) {
  return {
    now: new Date(iso),
    history: { getBars } as never,
    logger: { warn: vi.fn() } as never,
    work: { instruments: new Map([[XYL, { symbol: 'XYL', assetClass: 'us_equity' }]]) } as never,
  };
}

function viewWith(close?: { price: string; end: number }): SeriesResolver {
  const id = dailyClose(XYL).id;
  return {
    value: (e) => (close && e.id === id ? new Decimal(close.price) : undefined),
    isStale: () => false,
    barEnd: (e) => (close && e.id === id ? close.end : undefined),
  };
}

describe('decisionCloseOf (N743, ADR 0207)', () => {
  it('is the session close for an order decided after the bell, not the last print', async () => {
    const got = await decisionCloseOf(
      ctxAt('2026-12-16T21:05:02Z'),
      viewWith({ price: '90.79', end: CLOSE }),
      XYL,
    );
    expect(got).toEqual({ price: new Decimal('90.79'), session: '2026-12-16' });
  });

  it('reads the day bar from the feed when the pass has no daily close of the instrument', async () => {
    const getBars = vi.fn().mockResolvedValue({
      bars: [{ start: '2026-12-16T05:00:00Z', close: '90.79' }],
    });
    const got = await decisionCloseOf(ctxAt('2026-12-16T21:05:02Z', getBars), viewWith(), XYL);
    expect(got?.price.toString()).toBe('90.79');
    expect(getBars).toHaveBeenCalledWith(
      expect.objectContaining({ interval: '1d', from: '2026-12-16', to: '2026-12-16' }),
    );
  });

  it("is that evening's close, and nothing the next morning (a pre-open join keeps its pre-open price)", async () => {
    const evening = await decisionCloseOf(
      ctxAt('2026-12-17T03:00:00Z'), // Dec 16, 10 PM New York
      viewWith({ price: '90.79', end: CLOSE }),
      XYL,
    );
    expect(evening?.session).toBe('2026-12-16');
    const morning = await decisionCloseOf(
      ctxAt('2026-12-17T13:00:00Z'), // Dec 17, 8 AM New York
      viewWith({ price: '90.79', end: CLOSE }),
      XYL,
    );
    expect(morning).toBeUndefined();
  });

  it('is nothing during the session, or when the close cannot be read', async () => {
    expect(
      await decisionCloseOf(
        ctxAt('2026-12-16T18:00:00Z'),
        viewWith({ price: '1', end: CLOSE }),
        XYL,
      ),
    ).toBeUndefined();
    const failing = vi.fn().mockRejectedValue(new Error('feed down'));
    expect(
      await decisionCloseOf(ctxAt('2026-12-16T21:05:02Z', failing), viewWith(), XYL),
    ).toBeUndefined();
  });
});
