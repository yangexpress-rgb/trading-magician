import { addDays, isTradingDay, nyDate, regularSession } from '../market/calendar';

/**
 * When the ML host is watched (N810): it makes the index outlook at fixed times of a
 * trading day, and nothing else can. The times are the companion's own clock
 * (`OUTLOOK_CLOCK` in apps/companion/src/lab-outlook-clock.ts).
 */
export const HOST_WATCH = {
  /** The pre-open snapshot: 9:10 AM, 20 minutes before the open. */
  preopenBeforeOpenMin: 20,
  /** The overnight number for the next session: 10 minutes before the close, 3:50 PM or 12:50 PM (N811). */
  precloseBeforeCloseMin: 10,
  /** The outcome: 31 minutes after the close, 4:31 PM or 1:31 PM on a half day. */
  outcomeAfterCloseMin: 31,
  /** The evening snapshot: 9:30 PM, 12 hours after the open, half days too. */
  eveningAfterOpenMin: 720,
  /** The host is judged from this long before a run ... */
  beforeMin: 30,
  /** ... to this long after it was due. */
  afterMin: 20,
} as const;

export type HostRun = 'preopen' | 'preclose' | 'outcome' | 'evening';

export interface WatchedRun {
  run: HostRun;
  /** When it is due, as a UTC ISO instant. */
  at: string;
}

const MIN = 60_000;

/** A New York day's scheduled runs; none when the market is closed. */
export function hostRuns(day: string): WatchedRun[] {
  const session = regularSession(day);
  if (!session) return [];
  const at = (from: string, minutes: number) =>
    new Date(Date.parse(from) + minutes * MIN).toISOString();
  return [
    { run: 'preopen', at: at(session.open, -HOST_WATCH.preopenBeforeOpenMin) },
    { run: 'preclose', at: at(session.close, -HOST_WATCH.precloseBeforeCloseMin) },
    { run: 'outcome', at: at(session.close, HOST_WATCH.outcomeAfterCloseMin) },
    { run: 'evening', at: at(session.open, HOST_WATCH.eveningAfterOpenMin) },
  ];
}

/** The run whose watch window holds this moment, if any; where two overlap, the earlier. */
export function watchedRun(now: Date): WatchedRun | undefined {
  const t = now.getTime();
  return hostRuns(nyDate(now)).find((r) => {
    const due = Date.parse(r.at);
    return t >= due - HOST_WATCH.beforeMin * MIN && t <= due + HOST_WATCH.afterMin * MIN;
  });
}

/** The next scheduled run after this moment. */
export function nextHostRun(now: Date): WatchedRun {
  let day = nyDate(now);
  for (;;) {
    const next = isTradingDay(day)
      ? hostRuns(day).find((r) => Date.parse(r.at) > now.getTime())
      : undefined;
    if (next) return next;
    day = addDays(day, 1);
  }
}
