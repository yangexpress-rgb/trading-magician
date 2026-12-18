import { describe, expect, it } from 'vitest';
import {
  OUTLOOK_SERIES,
  OutlookCallInput,
  outlookCallPUp,
  outlookCallTier,
  outlookCallWindow,
  outlookTier,
} from './index-outlook';

describe('daily index outlook (N793)', () => {
  it('has six series; the overnight ones are evening-only (reading 24)', () => {
    expect(OUTLOOK_SERIES.map((s) => s.key)).toEqual([
      'index-v1-spx-cc',
      'index-v1-spx-oc',
      'index-v1-spx-co',
      'index-v1-ndx-cc',
      'index-v1-ndx-oc',
      'index-v1-ndx-co',
    ]);
    for (const s of OUTLOOK_SERIES)
      expect(s.snapshots).toEqual(s.label === 'co' ? ['close'] : ['close', 'preopen']);
  });

  it('opens the call window at the prior close and shuts it at 09:30', () => {
    // Thursday 2026-12-17 evening: the call is for Friday the 18th.
    const evening = outlookCallWindow(new Date('2026-12-17T22:00:00Z'));
    expect(evening).toEqual({
      day: '2026-12-18',
      opensAt: '2026-12-17T21:00:00.000Z',
      closesAt: '2026-12-18T14:30:00.000Z',
      open: true,
    });
    // 09:29:59 New York still counts; 09:30:00 is the next session's window, not yet open.
    expect(outlookCallWindow(new Date('2026-12-18T14:29:59Z'))).toMatchObject({
      day: '2026-12-18',
      open: true,
    });
    expect(outlookCallWindow(new Date('2026-12-18T14:30:00Z'))).toMatchObject({
      day: '2026-12-21',
      opensAt: '2026-12-18T21:00:00.000Z',
      open: false,
    });
    // Saturday: Monday's call, open since Friday's close.
    expect(outlookCallWindow(new Date('2026-12-19T15:00:00Z'))).toMatchObject({
      day: '2026-12-21',
      open: true,
    });
  });

  it('takes only the six confidence steps', () => {
    const call = { index: 'spx', direction: 'up', confidence: 70 };
    expect(OutlookCallInput.safeParse(call).success).toBe(true);
    expect(OutlookCallInput.safeParse({ ...call, confidence: 72 }).success).toBe(false);
    expect(OutlookCallInput.safeParse({ ...call, confidence: 50 }).success).toBe(false);
    expect(OutlookCallInput.safeParse({ ...call, index: 'spy' }).success).toBe(false);
  });

  it('reads a call as a probability of an up day, with its tier', () => {
    expect(outlookCallPUp({ direction: 'up', confidence: 70 })).toBeCloseTo(0.7, 12);
    expect(outlookCallPUp({ direction: 'down', confidence: 70 })).toBeCloseTo(0.3, 12);
    expect([55, 60, 70, 75, 80].map(outlookCallTier)).toEqual([
      'no_edge',
      'lean',
      'lean',
      'strong',
      'strong',
    ]);
    expect([0.5, 0.56, 0.44, 0.65, 0.35, 0.3].map(outlookTier)).toEqual([
      'no_edge',
      'lean',
      'lean',
      'strong',
      'strong',
      'strong',
    ]);
  });
});
