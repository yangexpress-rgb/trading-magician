import { describe, expect, it } from 'vitest';
import { tradingDays } from '../market/calendar';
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

  it('a spike wins on a close at the move within its bars, with no stop (N900)', () => {
    const spike = { kind: 'spike', movePct: 5, bars: 3 } as const;
    // A fall of 10% doesn't stop it; close 3 = 106 ≥ +5% from the 100 fill.
    const won = labLabelAt(s([95, 100, 90, 100, 106], [95, 90, 92, 106, 106]), 0, spike, 0)!;
    expect([won.decidedIndex, won.reason, won.win]).toEqual([3, 'target', true]);
    // The gap from the 95 close to the 100 open is 5.26% of an 11.58% move.
    expect(won.gapPct).toBeCloseTo((100 / 95 - 1) * 100, 10);
    expect(won.movePct).toBeCloseTo((106 / 95 - 1) * 100, 10);
    const lost = labLabelAt(s([0, 100, 100, 100, 100], [100, 80, 104, 104, 104]), 0, spike, 0)!;
    expect([lost.decidedIndex, lost.reason, lost.win]).toEqual([3, 'time', false]);
  });

  it('is unknown until the exit fills', () => {
    const labels = labLabels(s([100, 100, 100, 100], [100, 100, 100, 100]), tb, 0);
    expect(labels.map((l) => l !== null)).toEqual([false, false, false, false]);
    expect(
      labLabelAt(s([100, 100, 100, 100, 100], [100, 100, 100, 100, 100]), 0, tb, 0),
    ).not.toBeNull();
  });

  it('has no label where the trade would exit after a long gap in the bars', () => {
    const cal = tradingDays('2016-06-01', '2017-06-30');
    // Bars 0..9 and 10..19; the target is reached at once from bar 2 on, else three sessions pass.
    const open = Array.from({ length: 20 }, () => 100);
    const close = Array.from({ length: 20 }, (_, t) => (t === 4 ? 107 : 100));
    const days = [...cal.slice(0, 10), ...cal.slice(31, 41)];
    const known = labLabels({ open, close }, tb, 0);
    const gapped = labLabels({ days, open, close }, tb, 0);
    const lost = gapped.flatMap((l, t) => (l === null && known[t] ? [t] : []));
    // Exits fill at t+4 here, so the last four decisions before the gap (bars 6..9) lose theirs.
    expect(lost).toEqual([6, 7, 8, 9]);
    for (const [t, l] of gapped.entries()) if (l) expect(l).toEqual(known[t]);
    // A trade that ends before the gap keeps its label, also when later bars are another company's.
    expect(gapped[3]).toMatchObject({ reason: 'target', exitIndex: 5 });
    // The same days without the gap: nothing is lost.
    expect(labLabels({ days: cal.slice(0, 20), open, close }, tb, 0)).toEqual(known);
  });
});
