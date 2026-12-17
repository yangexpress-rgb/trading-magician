import { describe, expect, it } from 'vitest';
import { labLabelAt, labLabels } from './labels';

const s = (open: number[], close: number[]) => ({ open, close });
const tb = { kind: 'triple_barrier', targetPct: 6, stopPct: 4, sessions: 3 } as const;

describe('Pattern Lab labels (N746)', () => {
  it('fills at the next open, checks closes, exits at the following open', () => {
    // decided on close 0; fills at open 1 = 100; close 2 = 106 ≥ +6% → exit at open 3.
    const l = labLabelAt(s([99, 100, 101, 107, 107], [99, 101, 106, 107, 107]), 0, tb, 0)!;
    expect([l.entryIndex, l.decidedIndex, l.exitIndex, l.reason, l.win]).toEqual([
      1,
      2,
      3,
      'target',
      true,
    ]);
    expect(l.ret).toBeCloseTo(0.07, 12);
  });

  it('a close at the stop exits; an intraday touch would not', () => {
    const l = labLabelAt(s([0, 100, 99, 95, 94], [0, 99, 96, 95, 94]), 0, tb, 0)!;
    expect([l.decidedIndex, l.reason, l.win]).toEqual([2, 'stop', false]);
  });

  it('the fill session counts as the first session held', () => {
    const l = labLabelAt(s([0, 100, 100, 100, 101], [0, 100, 100, 100, 100]), 0, tb, 0)!;
    expect([l.decidedIndex, l.exitIndex, l.reason]).toEqual([3, 4, 'time']);
  });

  it('slippage both ways', () => {
    const l = labLabelAt(s([0, 100, 100, 100, 100], [0, 100, 100, 100, 100]), 0, tb, 5)!;
    expect(l.entryPrice).toBeCloseTo(100.05, 12);
    expect(l.exitPrice).toBeCloseTo(99.95, 12);
    expect(l.win).toBe(false);
  });

  it('forward return wins when the return after costs is positive', () => {
    const fr = { kind: 'forward_return', sessions: 2 } as const;
    const l = labLabelAt(s([0, 100, 100, 103], [0, 100, 120, 100]), 0, fr, 5)!;
    expect([l.decidedIndex, l.reason, l.win]).toEqual([2, 'time', true]);
  });

  it('is unknown until the exit fills', () => {
    const labels = labLabels(s([100, 100, 100, 100], [100, 100, 100, 100]), tb, 0);
    expect(labels.map((l) => l !== null)).toEqual([false, false, false, false]);
    expect(
      labLabelAt(s([100, 100, 100, 100, 100], [100, 100, 100, 100, 100]), 0, tb, 0),
    ).not.toBeNull();
  });
});
