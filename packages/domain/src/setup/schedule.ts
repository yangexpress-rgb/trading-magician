import { addDays, isTradingDay, NYSE_ZONE, nyDate, regularSession } from '../market/calendar';
import { storeNightDue } from '../market-store/update-watch';
import { STUDIO_TIMING_DEFAULTS, storeUpdateDueAt, type StudioTiming } from './timing';
import { zonedWallTimeToIso } from '../time';

/**
 * When a job of Patterns › Setup runs (N909, spec patterns_setup_tab_spec_v1 §3.2). Times are New
 * York wall-clock times, except a Railway cron, whose schedule Railway keeps in UTC. From a
 * schedule the page works out the "When" line, the next due time and whether a job is Late: none
 * of these is typed by hand.
 */
export type SetupSchedule =
  /** A loop that runs again this long after its last run ended. */
  | { kind: 'every'; minutes: number }
  /** A loop that runs all the time, looking every `seconds`. */
  | { kind: 'always'; seconds: number }
  /** Once a day at a New York time: on trading days only, or every day. */
  | { kind: 'daily'; at: string; days: 'trading' | 'all'; lateAfterMin: number }
  /** On trading days, minutes from the open or the close (so half days move with the close). */
  | { kind: 'session'; anchor: 'open' | 'close'; offsetMin: number; lateAfterMin: number }
  /** Railway's cron, kept in UTC: once a day at a UTC time. */
  | { kind: 'utc'; at: string; lateAfterMin: number }
  /** The market store's night: from 10 PM every night, finished by 6 AM on trading days (N892). */
  | { kind: 'nightly' }
  /** Runs as part of another job, when that job has something for it. */
  | { kind: 'with'; job: string; when: string }
  /** A schedule told in words only (a window the job keeps itself); never judged Late. */
  | { kind: 'note'; when: string };

const MIN = 60_000;

const instant = (day: string, hhmm: string): number =>
  Date.parse(zonedWallTimeToIso(`${day}T${hhmm}`, NYSE_ZONE) ?? '');

/** "15:50" as "3:50 PM". */
export function clock12(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${String(m).padStart(2, '0')} ${suffix}`;
}

const addMin = (hhmm: string, minutes: number): string => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  const total = (((h * 60 + m + minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

const nyHHMM = (t: number): string =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: NYSE_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(t));

const every = (minutes: number): string => {
  if (minutes < 1) return `Every ${Math.round(minutes * 60)} seconds`;
  if (minutes === 1) return 'Every minute';
  if (minutes % 1440 === 0) return minutes === 1440 ? 'Once a day' : `Every ${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? 'Every hour' : `Every ${minutes / 60} hours`;
  return `Every ${minutes} minutes`;
};

/** The schedule in one plain line, e.g. "Trading days, 9:10 AM" or "Every 15 minutes". */
export function whenText(
  s: SetupSchedule,
  now: Date = new Date(),
  timing: StudioTiming = STUDIO_TIMING_DEFAULTS,
): string {
  switch (s.kind) {
    case 'every':
      return every(s.minutes);
    case 'always':
      return `All the time, looks ${every(s.seconds / 60).toLowerCase()}`;
    case 'daily':
      return `${s.days === 'trading' ? 'Trading days' : 'Every day'}, ${clock12(s.at)}`;
    case 'session': {
      const full = addMin(s.anchor === 'open' ? '09:30' : '16:00', s.offsetMin);
      const half = s.anchor === 'close' ? addMin('13:00', s.offsetMin) : null;
      return `Trading days, ${clock12(full)}${half ? ` (${clock12(half)} on half days)` : ''}`;
    }
    case 'utc': {
      const today = new Date(now);
      const [h, m] = s.at.split(':').map(Number) as [number, number];
      const t = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), h, m);
      return `Every day, ${clock12(nyHHMM(t))} (Railway's clock: ${s.at} UTC)`;
    }
    case 'nightly':
      return `Every night from ${clock12(timing.nightAt)}, finished by ${clock12(storeUpdateDueAt(timing))} on trading days`;
    case 'with':
    case 'note':
      return s.when;
  }
}

/** Due instants of a fixed-time schedule on one New York day (none on a closed day). */
function dueOn(s: SetupSchedule, day: string): number[] {
  switch (s.kind) {
    case 'daily':
      return s.days === 'trading' && !isTradingDay(day) ? [] : [instant(day, s.at)];
    case 'session': {
      const session = regularSession(day);
      if (!session) return [];
      return [Date.parse(s.anchor === 'open' ? session.open : session.close) + s.offsetMin * MIN];
    }
    case 'utc': {
      // The UTC day that starts inside this New York day's afternoon is close enough: one a day.
      const [y, mo, d] = day.split('-').map(Number) as [number, number, number];
      const [h, m] = s.at.split(':').map(Number) as [number, number];
      return [Date.UTC(y, mo - 1, d, h, m)];
    }
    default:
      return [];
  }
}

/** The last time a fixed-time job was due at or before `now`, epoch ms. */
export function lastDue(
  s: SetupSchedule,
  now: Date,
  timing: StudioTiming = STUDIO_TIMING_DEFAULTS,
): number | null {
  const t = now.getTime();
  if (s.kind === 'nightly') {
    const night = storeNightDue(now, timing);
    return instant(night.day, storeUpdateDueAt(timing));
  }
  let day = nyDate(new Date(t + 86_400_000));
  for (let i = 0; i < 12; i++) {
    const hits = dueOn(s, day).filter((x) => x <= t);
    if (hits.length) return Math.max(...hits);
    day = addDays(day, -1);
  }
  return null;
}

/** The next time a job is due after `now`, given when it last started (for loops). */
export function nextDue(
  s: SetupSchedule,
  now: Date,
  last: { start: string | null; end: string | null } | null,
  timing: StudioTiming = STUDIO_TIMING_DEFAULTS,
): number | null {
  const t = now.getTime();
  switch (s.kind) {
    case 'every': {
      const from = last?.end ?? last?.start;
      return from ? Math.max(t, Date.parse(from) + s.minutes * MIN) : t;
    }
    case 'always':
      return t + s.seconds * 1000;
    case 'nightly': {
      // A start after midnight is the night of the day before, so look from yesterday.
      let day = addDays(nyDate(now), -1);
      for (let i = 0; i < 4; i++) {
        const from = instant(timing.nightAt < '12:00' ? addDays(day, 1) : day, timing.nightAt);
        if (from > t) return from;
        day = addDays(day, 1);
      }
      return null;
    }
    case 'with':
    case 'note':
      return null;
    default: {
      let day = nyDate(now);
      for (let i = 0; i < 12; i++) {
        const hits = dueOn(s, day).filter((x) => x > t);
        if (hits.length) return Math.min(...hits);
        day = addDays(day, 1);
      }
      return null;
    }
  }
}

export type SetupJobStatus = 'ok' | 'running' | 'late' | 'failed' | 'off' | 'unknown';

/** What a host said of a job's last run. Times are ISO instants. */
export interface SetupJobRun {
  start: string | null;
  end: string | null;
  ok: boolean | null;
  running?: boolean | undefined;
  /** The job is switched off on purpose. */
  off?: boolean | undefined;
}

/**
 * OK, Running, Late, Failed or Off, worked out from the schedule and the last run (§3.2): Late when
 * the job has not run inside its expected window. Unknown while the host has said nothing of it.
 */
export function jobStatus(
  s: SetupSchedule,
  run: SetupJobRun | null,
  now: Date,
  timing: StudioTiming = STUDIO_TIMING_DEFAULTS,
): SetupJobStatus {
  if (run?.off) return 'off';
  if (run?.running) return 'running';
  if (!run || (!run.start && !run.end)) return 'unknown';
  if (run.ok === false) return 'failed';
  const t = now.getTime();
  const ended = Date.parse(run.end ?? run.start ?? '');
  switch (s.kind) {
    case 'every':
      // Twice the gap, and ten minutes for a slow pass, before it reads late.
      return t - ended > (2 * s.minutes + 10) * MIN ? 'late' : 'ok';
    case 'always':
      return t - ended > Math.max(10 * MIN, 5 * s.seconds * 1000) ? 'late' : 'ok';
    case 'with':
    case 'note':
      return 'ok';
    case 'nightly': {
      const night = storeNightDue(now, timing);
      return ended < Date.parse(night.from) ? 'late' : 'ok';
    }
    default: {
      const due = lastDue(s, now, timing);
      if (due === null) return 'ok';
      const grace = s.lateAfterMin * MIN;
      // Due, its window over, and no run started since it was due (a little early counts).
      const started = Date.parse(run.start ?? run.end ?? '');
      if (t > due + grace && started < due - 30 * MIN) return 'late';
      return 'ok';
    }
  }
}
