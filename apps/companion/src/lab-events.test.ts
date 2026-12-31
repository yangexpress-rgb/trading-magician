import { describe, expect, it } from 'vitest';
import { countLabEvents, labEventVerdict } from './lab-events';

/** The count at the run's start (design v3 §3, §4.2; N968). */

const DAY = 86_400_000;
// Bar ends at 21:00Z on consecutive days from 2018-01-02.
const end = (i: number) => Date.parse('2018-01-02T21:00:00Z') + i * DAY;
const clock = Array.from({ length: 1200 }, (_, i) => end(i));

describe('counting events', () => {
  it('counts every mark, those a window apart, the years, and lists them oldest first', () => {
    const r = countLabEvents({
      marked: [
        {
          symbol: 'BBB',
          marks: [end(5), end(8), end(30)],
          clock,
          steps: 1200,
          trueSteps: 9,
          unknownSteps: 20,
        },
        {
          symbol: 'AAA',
          marks: [end(5), end(400), end(800)],
          clock,
          steps: 1200,
          trueSteps: 3,
          unknownSteps: 0,
        },
      ],
      window: 10,
      minimum: { events: 5, years: 3 },
    });
    expect(r.count).toMatchObject({
      events: 6,
      // BBB's second mark is 3 bars after its first.
      apart: 5,
      years: 3,
      firstDay: '2018-01-07',
      instruments: 2,
      bars: 2400,
      trueBars: 12,
      unknownBars: 20,
      enough: true,
    });
    expect(r.list.slice(0, 2).map((e) => e.symbol)).toEqual(['AAA', 'BBB']);
    expect(r.list[0]).toMatchObject({ day: '2018-01-07', entryDay: '2018-01-08' });
  });

  it('a mark on the last bar has no entry', () => {
    const r = countLabEvents({
      marked: [
        { symbol: 'QQQ', marks: [end(1199)], clock, steps: 1200, trueSteps: 1, unknownSteps: 0 },
      ],
      window: 10,
      minimum: { events: 30, years: 3 },
    });
    expect(r.list[0]?.entryDay).toBeNull();
    expect(r.count.enough).toBe(false);
  });

  it('too few events: no verdict, with the count and what is needed', () => {
    const r = countLabEvents({
      marked: [
        {
          symbol: 'QQQ',
          marks: [end(10), end(500)],
          clock,
          steps: 1200,
          trueSteps: 2,
          unknownSteps: 0,
        },
      ],
      window: 10,
      minimum: { events: 30, years: 3 },
    });
    expect(labEventVerdict(r.count, true)).toEqual({
      code: 'too_few',
      text: 'Too few events, no verdict: 2 separate events in 2 years; at least 30 in at least 3 years are needed.',
    });
  });
});
