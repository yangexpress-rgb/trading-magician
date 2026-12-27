import { describe, expect, it } from 'vitest';
import { jobStatus, lastDue, nextDue, whenText, type SetupSchedule } from './schedule';
import { plainLine } from './report';

const preopen: SetupSchedule = {
  kind: 'session',
  anchor: 'open',
  offsetMin: -20,
  lateAfterMin: 20,
};
const preclose: SetupSchedule = {
  kind: 'session',
  anchor: 'close',
  offsetMin: -10,
  lateAfterMin: 10,
};

describe('Setup schedules', () => {
  it('says when in plain words, New York time', () => {
    expect(whenText(preopen)).toBe('Trading days, 9:10 AM');
    expect(whenText(preclose)).toBe('Trading days, 3:50 PM (12:50 PM on half days)');
    expect(whenText({ kind: 'every', minutes: 15 })).toBe('Every 15 minutes');
    expect(whenText({ kind: 'every', minutes: 1 / 3 })).toBe('Every 20 seconds');
    expect(whenText({ kind: 'daily', at: '20:15', days: 'trading', lateAfterMin: 5 })).toBe(
      'Trading days, 8:15 PM',
    );
    // 07:30 UTC is 2:30 AM in New York in winter.
    expect(
      whenText({ kind: 'utc', at: '07:30', lateAfterMin: 60 }, new Date('2026-12-27T12:00:00Z')),
    ).toBe("Every day, 2:30 AM (Railway's clock: 07:30 UTC)");
  });

  it('finds the next and last due times over a weekend', () => {
    // Sunday Dec 27, 2026, 10:00 New York.
    const now = new Date('2026-12-27T15:00:00Z');
    expect(new Date(nextDue(preopen, now, null) ?? 0).toISOString()).toBe(
      '2026-12-28T14:10:00.000Z',
    );
    expect(new Date(lastDue(preopen, now) ?? 0).toISOString()).toBe('2026-12-24T14:10:00.000Z');
    // Dec 24 was a half day: the overnight number came at 12:50.
    expect(new Date(lastDue(preclose, now) ?? 0).toISOString()).toBe('2026-12-24T17:50:00.000Z');
  });

  it('marks a job Late only once its window has passed without a run', () => {
    const due = new Date('2026-12-28T14:10:00Z');
    const before = { start: '2026-12-24T14:10:05Z', end: '2026-12-24T14:11:00Z', ok: true };
    expect(jobStatus(preopen, before, new Date(due.getTime() + 10 * 60_000))).toBe('ok');
    expect(jobStatus(preopen, before, new Date(due.getTime() + 25 * 60_000))).toBe('late');
    const ran = { start: '2026-12-28T14:10:03Z', end: '2026-12-28T14:11:00Z', ok: true };
    expect(jobStatus(preopen, ran, new Date(due.getTime() + 25 * 60_000))).toBe('ok');
    expect(jobStatus(preopen, { ...ran, ok: false }, due)).toBe('failed');
    expect(jobStatus(preopen, null, due)).toBe('unknown');
    expect(jobStatus(preopen, { ...ran, off: true }, due)).toBe('off');
    expect(jobStatus(preopen, { ...ran, running: true }, due)).toBe('running');
  });

  it('marks a loop Late after twice its gap', () => {
    const every: SetupSchedule = { kind: 'every', minutes: 15 };
    const run = { start: '2026-12-27T14:00:00Z', end: '2026-12-27T14:00:02Z', ok: true };
    expect(jobStatus(every, run, new Date('2026-12-27T14:30:00Z'))).toBe('ok');
    expect(jobStatus(every, run, new Date('2026-12-27T14:45:00Z'))).toBe('late');
  });

  it("judges the store's night by its 6 AM deadline", () => {
    const nightly: SetupSchedule = { kind: 'nightly' };
    // Monday Dec 28, 7:00 New York: the night that began Sunday 22:00 must be done.
    const now = new Date('2026-12-28T12:00:00Z');
    expect(jobStatus(nightly, { start: null, end: '2026-12-28T03:10:00Z', ok: true }, now)).toBe(
      'ok',
    );
    expect(jobStatus(nightly, { start: null, end: '2026-12-26T03:10:00Z', ok: true }, now)).toBe(
      'late',
    );
  });
});

describe('plainLine', () => {
  it('keeps no user name, path or key', () => {
    expect(plainLine('copied to /Users/yong/Backups/ml (3 files)')).toBe(
      'copied to ~/Backups/ml (3 files)',
    );
    expect(plainLine('token tma_abcdefghijklmnop refused')).toBe('token [hidden] refused');
    expect(plainLine('postgres://u:secret@localhost/db')).toBe('postgres://[hidden]@localhost/db');
    expect(plainLine('commit 83eb814086e021c053b3e80da6bea1ddd48f239c')).toContain('83eb8140');
  });
});
