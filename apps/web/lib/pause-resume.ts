import type { StrategyRunStateDto } from '@tm/contracts';

const openDay = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  month: 'short',
  day: 'numeric',
});
const openClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour: 'numeric',
  minute: '2-digit',
});

/**
 * What a paused run does next, after its reason (N551): the automatic resume
 * the worker will make (N283, N301), or that only a person can resume it.
 */
export function pauseNextLine(autoResume: StrategyRunStateDto['autoResume']): string {
  if (!autoResume) return 'It sends no new orders until it is resumed.';
  switch (autoResume.kind) {
    case 'at_open': {
      const at = new Date(autoResume.at);
      return `It resumes on its own at the next market open, ${openClock.format(at)} ET ${openDay.format(at)} (automatic retry ${autoResume.attempt} of ${autoResume.of}), and stays paused if its orders are refused again before one fills. You can also resume it now.`;
    }
    case 'when_clear':
      return autoResume.cause === 'reconciliation'
        ? 'It resumes on its own once a later reconciliation of its account comes back clean. You can also resume it now.'
        : autoResume.cause === 'feed'
          ? 'It resumes on its own once its prices are current again. You can also resume it now.'
          : 'It resumes on its own once the broker answers normally again. You can also resume it now.';
    case 'gave_up':
      return autoResume.cause === 'rejects'
        ? 'Its automatic retries at the open are used up with nothing filled, so it sends no new orders until it is resumed.'
        : 'Its automatic resumes for today are used up, so it sends no new orders until it is resumed.';
  }
}
