import { describe, expect, it } from 'vitest';
import { LAB_EACH_SCORER_VERSION } from '@tm/domain';
import { LAB_NO_EFFECT_CENTRE_MAX, labEventNoEffect } from './lab-event-no-effect';
import { eventT, tCrit95 } from './lab-event-score';

describe('the known-answer check’s no-effect rules (N990)', () => {
  it('scorer v1’s control fails them: not centred, and it "holds up" against the rule', () => {
    const trials = labEventNoEffect('stock-year');
    expect(trials.map((t) => t.rule)).toEqual(['loser', 'winner']);
    for (const t of trials) expect(t.ok).toBe(false);
    const [loser, winner] = trials;
    // The bias runs as runs 45 to 53 showed: below zero for losers, above for winners.
    expect(loser!.centre[0]!).toBeLessThan(-LAB_NO_EFFECT_CENTRE_MAX);
    expect(winner!.centre[0]!).toBeGreaterThan(LAB_NO_EFFECT_CENTRE_MAX);
  });

  it('scorer v2’s control passes them: no difference, centred within 0.3 of zero', () => {
    for (const t of labEventNoEffect('same-day')) {
      expect(t.code).toBe('none');
      for (const c of t.centre) expect(Math.abs(c!)).toBeLessThanOrEqual(LAB_NO_EFFECT_CENTRE_MAX);
      expect(t.ok).toBe(true);
      expect(t.eventDays).toBeGreaterThan(100);
    }
  });

  it('still finds a real effect built from past returns (each stock’s own drift is momentum)', () => {
    // With each stock's own yearly drift, a 20-bar loser keeps losing that year: a real effect.
    const [loser, winner] = labEventNoEffect('same-day', { drift: 'stock' });
    expect(loser!.code).toBe('holds');
    expect(winner!.code).toBe('holds');
    expect(Math.abs(loser!.centre[0]!)).toBeLessThanOrEqual(LAB_NO_EFFECT_CENTRE_MAX);
  });
});

describe('scorer v2’s statistics (N990)', () => {
  it('has the one-sided 5% t bar', () => {
    expect(tCrit95(0)).toBe(Infinity);
    expect(tCrit95(1)).toBeCloseTo(6.314, 2);
    expect(tCrit95(5)).toBeCloseTo(2.015, 2);
    expect(tCrit95(30)).toBeCloseTo(1.697, 3);
    expect(tCrit95(1000)).toBeCloseTo(1.646, 3);
    expect(LAB_EACH_SCORER_VERSION).toBe(2);
  });

  it('weights the mean by event and takes its error from the daily sums', () => {
    // Day 0: three events of +1; day 2: one event of -1. Per event +0.5; per day 0.
    const sum = [3, 0, -1, 0];
    const cnt = [3, 0, 1, 0];
    const r = eventT(sum, cnt, 0);
    expect(r.mean).toBeCloseTo(0.5, 12);
    expect(r.days).toBe(2);
    // u = [3 - 1.5, 0, -1 - 0.5, 0] = [1.5, 0, -1.5, 0]; se = sqrt(4.5) / 4.
    expect(r.t).toBeCloseTo(0.5 / (Math.sqrt(4.5) / 4), 10);
  });
});
