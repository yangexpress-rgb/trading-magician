import { describe, expect, it } from 'vitest';
import { backfillStarts, pollDue } from './job';

const d = (iso: string) => new Date(iso);
const state = (lastRunAt: string | null, lastOkAt: string | null = lastRunAt) => ({
  lastRunAt: lastRunAt ? d(lastRunAt) : null,
  lastOkAt: lastOkAt ? d(lastOkAt) : null,
});

describe('pollDue (brief v0.2 §4)', () => {
  it('polls in the evening once the publication time has passed, once', () => {
    // Tue 2026-12-01: publication 23:00Z.
    expect(pollDue(state('2026-12-01T13:00:00Z'), d('2026-12-01T22:59:00Z'))).toBeUndefined();
    expect(pollDue(state('2026-12-01T13:00:00Z'), d('2026-12-01T23:00:30Z'))).toBe('evening');
    expect(pollDue(state('2026-12-01T23:00:05Z'), d('2026-12-01T23:30:00Z'))).toBeUndefined();
  });

  it('retries at 08:00 only when the evening poll failed', () => {
    const morning = d('2026-12-02T13:00:10Z');
    expect(pollDue(state('2026-12-01T23:00:05Z'), morning)).toBeUndefined();
    expect(pollDue(state('2026-12-01T23:00:05Z', '2026-11-30T23:00:05Z'), morning)).toBe('retry');
    // Once: the retry ran, failed again, and nothing more is due until the evening.
    expect(
      pollDue(state('2026-12-02T13:00:10Z', '2026-11-30T23:00:05Z'), d('2026-12-02T16:00:00Z')),
    ).toBeUndefined();
    // Not before 08:00.
    expect(
      pollDue(state('2026-12-01T23:00:05Z', '2026-11-30T23:00:05Z'), d('2026-12-02T12:59:00Z')),
    ).toBeUndefined();
  });

  it('retries on a Saturday morning for a failed Friday, and never polls a holiday evening', () => {
    expect(
      pollDue(state('2026-12-04T23:00:05Z', '2026-12-03T23:00:05Z'), d('2026-12-05T13:30:00Z')),
    ).toBe('retry');
    // Thanksgiving evening: no publication slot.
    expect(
      pollDue(state('2026-11-26T13:30:00Z', '2026-11-25T23:00:05Z'), d('2026-11-26T23:30:00Z')),
    ).toBeUndefined();
  });
});

describe('backfillStarts', () => {
  it('starts five years back, then a month later each time', () => {
    expect(backfillStarts('2026-12-01').slice(0, 3)).toEqual([
      '2021-12-01',
      '2022-01-01',
      '2022-02-01',
    ]);
  });
});
