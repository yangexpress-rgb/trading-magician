import { describe, expect, it } from 'vitest';
import {
  deltaCheckLine,
  deltaExitReason,
  deltaSkipLines,
  deltaTouch,
  pinLegDue,
  pinTimeReached,
  positionExits,
  type DeltaExit,
  type PinExit,
} from './process-leg-exits';
import { processExitSchema } from './schema';

/** The missing exits (brief v0.1 §6, N714, N715): the pure rules both engines share. */

const delta: DeltaExit = { kind: 'optionDelta', id: 'd', delta: '0.5' };
const pin: PinExit = { kind: 'optionPin', id: 'p', time: '15:00', bufferPct: '0' };
const leg = (symbol: string, d: number | undefined, source: 'broker' | 'app' = 'broker') => ({
  symbol,
  words: `SPY ${symbol} put`,
  delta: d,
  ...(d === undefined ? { missing: 'no two-sided quote' } : { source }),
});

describe('A: the delta touch', () => {
  it('fires on |delta| at or past the threshold, for puts and calls alike', () => {
    const t = deltaTouch(delta, [leg('640', -0.5), leg('700', 0.49)]);
    expect(t?.touched.map((l) => l.symbol)).toEqual(['640']);
    expect(deltaTouch(delta, [leg('700', 0.52)])?.touched).toHaveLength(1);
  });

  it('A2: a leg with no delta is skipped and listed, never guessed', () => {
    const t = deltaTouch(delta, [leg('640', undefined), leg('700', 0.2, 'app')])!;
    expect(t.touched).toEqual([]);
    expect(t.skipped.map((l) => l.symbol)).toEqual(['640']);
    expect(deltaCheckLine('Block 1 (Sell put + Sell call)', delta, t)).toBe(
      'Block 1 (Sell put + Sell call) delta exit at 0.5: SPY 640 put no delta (no two-sided quote) · SPY 700 put 0.20 (app)',
    );
    expect(deltaSkipLines(t)).toEqual([
      'Delta exit not judged for SPY 640 put: no delta (no two-sided quote)',
    ]);
  });

  it('is not judged when not armed, and the four existing exits stay as they were', () => {
    expect(deltaTouch(undefined, [leg('640', -0.9)])).toBeUndefined();
    expect(
      positionExits([
        { kind: 'optionStop', id: 's', multiple: '3' },
        delta,
        pin,
        { kind: 'optionRoll', id: 'r', days: 2 },
      ]).map((e) => e.kind),
    ).toEqual(['optionStop']);
  });

  it('names the leg, its delta and its source in the close reason', () => {
    expect(deltaExitReason('Block 1 (Sell put)', delta, [leg('640', -0.52)], 'contract')).toBe(
      "Closed early: Block 1 (Sell put)'s delta exit fired: delta −0.52 (broker) on the SPY 640 put, at 0.5, so the app closes the contract and the block's Closed early transition follows.",
    );
  });
});

describe('B: the expiry-day close', () => {
  it('B2: in the money, or within the buffer of the strike; out of it not', () => {
    const put = { right: 'put' as const, strike: '95' };
    const call = { right: 'call' as const, strike: '105' };
    expect(pinLegDue(put, '94.99', '0')).toBe(true);
    expect(pinLegDue(put, '95', '0')).toBe(false);
    expect(pinLegDue(put, '95.5', '1')).toBe(true);
    expect(pinLegDue(put, '95.5', '0.2')).toBe(false);
    expect(pinLegDue(call, '105.01', '0')).toBe(true);
    expect(pinLegDue(call, '104', '0.5')).toBe(false);
  });

  it('starts at its time on the expiry date only, moved back on an early-close day', () => {
    const expiry = '2026-12-18';
    // 15:00 New York (EST) is 20:00Z.
    expect(pinTimeReached(pin, expiry, new Date('2026-12-18T19:59:00Z'), expiry)).toBe(false);
    expect(pinTimeReached(pin, expiry, new Date('2026-12-18T20:00:00Z'), expiry)).toBe(true);
    expect(pinTimeReached(pin, expiry, new Date('2026-12-17T20:30:00Z'), '2026-12-17')).toBe(false);
    // 2026-11-27 closes at 13:00: 15:00 moves back to 12:00 (17:00Z).
    const half = '2026-11-27';
    expect(pinTimeReached(pin, half, new Date('2026-11-27T16:59:00Z'), half)).toBe(false);
    expect(pinTimeReached(pin, half, new Date('2026-11-27T17:00:00Z'), half)).toBe(true);
  });

  it('saves only a time in the session and a buffer of 0% to 20%', () => {
    expect(processExitSchema.safeParse(pin).success).toBe(true);
    expect(processExitSchema.safeParse({ ...pin, time: '16:30' }).success).toBe(false);
    expect(processExitSchema.safeParse({ ...pin, bufferPct: '25' }).success).toBe(false);
    expect(processExitSchema.safeParse({ ...delta, delta: '1' }).success).toBe(false);
    expect(processExitSchema.safeParse({ ...delta, scope: 'leg' }).success).toBe(true);
  });
});
