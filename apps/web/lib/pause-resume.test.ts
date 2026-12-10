import { describe, expect, it } from 'vitest';
import { runAutoResume } from '@tm/db';
import { pauseNextLine } from './pause-resume';

const LA = { timeZone: 'America/Los_Angeles', locale: 'en-US' };

describe('a paused run says what happens next (N551)', () => {
  it('repeated rejects: retries at the next regular open, retry 1 of 2', () => {
    // Paused Thu 2026-12-03 at 10:00 ET: the next open is Fri Dec 4, 9:30 ET.
    const at = Date.parse('2026-12-03T15:00:03Z');
    const resume = runAutoResume({ autoPause: { kind: 'repeated_rejects', at } });
    expect(resume).toEqual({ kind: 'at_open', at: '2026-12-04T14:30:00.000Z', attempt: 1, of: 2 });
    expect(pauseNextLine(resume, LA)).toBe(
      'It resumes on its own at the next market open, 6:30 AM PT Fri, Dec 4 (automatic retry 1 of 2), and stays paused if its orders are refused again before one fills. You can also resume it now.',
    );
  });

  it('repeated rejects with both retries used: only a person resumes it', () => {
    const resume = runAutoResume({
      autoPause: { kind: 'repeated_rejects', at: Date.parse('2026-12-03T15:00:03Z') },
      rejectRetries: 2,
    });
    expect(resume).toEqual({ kind: 'gave_up', cause: 'rejects' });
    expect(pauseNextLine(resume, LA)).toMatch(
      /used up with nothing filled, so it sends no new orders/,
    );
  });

  it('an outage lifts once it clears; a pause the worker has not taken on reads as before', () => {
    expect(pauseNextLine(runAutoResume({ autoPause: { kind: 'feed_loss', at: 0 } }), LA)).toBe(
      'It resumes on its own once its prices are current again. You can also resume it now.',
    );
    expect(pauseNextLine(runAutoResume({}), LA)).toBe(
      'It sends no new orders until it is resumed.',
    );
    expect(pauseNextLine(undefined, LA)).toBe('It sends no new orders until it is resumed.');
  });
});
