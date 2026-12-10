import { describe, expect, it } from 'vitest';
import { pausedFor, pausedSince, pauseText } from './pause-control';

describe('Pause wording (N671)', () => {
  it('states plainly what pausing cancels and that positions stay', () => {
    expect(pauseText(1)).toBe(
      "Pausing cancels this strategy's 1 working order. Its positions stay as they are.",
    );
    expect(pauseText(3)).toBe(
      "Pausing cancels this strategy's 3 working orders. Its positions stay as they are.",
    );
    expect(pauseText(0)).toBe(
      'This strategy has no working orders to cancel. Its positions stay as they are.',
    );
    expect(pauseText(null)).toBe(
      "Pausing cancels this strategy's working orders. Its positions stay as they are.",
    );
  });

  it('says since when in the Profile time zone, zone named, and for how long', () => {
    // S00085, Dec 9: paused at 11:01 AM New York.
    const at = '2026-12-09T16:01:00Z';
    expect(pausedSince(at, { timeZone: 'America/New_York', locale: 'en-US' })).toBe(
      'Dec 9, 11:01 AM ET',
    );
    expect(pausedSince(at, { timeZone: 'America/Los_Angeles', locale: 'en-US' })).toBe(
      'Dec 9, 8:01 AM PT',
    );
    expect(pausedFor(at, Date.parse(at) + 30_000)).toBe('less than a minute');
    expect(pausedFor(at, Date.parse(at) + 4 * 60_000)).toBe('4 min');
    expect(pausedFor(at, Date.parse(at) + (3 * 60 + 12) * 60_000)).toBe('3 h 12 min');
    expect(pausedFor(at, Date.parse(at) + 49 * 60 * 60_000)).toBe('2 d 1 h');
  });
});
