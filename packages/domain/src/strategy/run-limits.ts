import { addDays, nyDate, NYSE_ZONE } from '../market/calendar';
import { zonedWallTimeToIso } from '../time';

/**
 * N772 (spec Dec 18 Q3): runs that stop themselves. A run may have a run-until
 * date (it stops at the end of that New York day) and may stop once its first
 * cycle has closed. A strategy tagged "test" gets a run-until date 7 days out
 * when it starts, unless the person chose another date or none.
 *
 * "Single cycle" (`reentry.mode: single_cycle`) is not this: it is every
 * strategy's default and means one open cycle at a time, re-entering after
 * each exit. Nothing here changes a run that is already going.
 */
export const TEST_RUN_DAYS = 7;
/** The furthest a run-until date may be from today. */
export const MAX_RUN_DAYS = 366;

export function isTestStrategy(tags: readonly string[]): boolean {
  return tags.some((t) => t.trim().toLowerCase() === 'test');
}

/** The run-until date a new run gets when the person didn't choose one. */
export function defaultRunUntilDate(tags: readonly string[], now: Date): string | null {
  return isTestStrategy(tags) ? addDays(nyDate(now), TEST_RUN_DAYS) : null;
}

/** The instant a run-until date ends: midnight New York time after that day. */
export function runUntilInstant(date: string): Date {
  const iso = zonedWallTimeToIso(`${addDays(date, 1)}T00:00:00`, NYSE_ZONE);
  if (!iso) throw new Error(`No New York time for ${date}`);
  return new Date(iso);
}

/** The New York date a stored run-until instant stands for. */
export function runUntilDate(instant: Date): string {
  return nyDate(new Date(instant.getTime() - 1));
}

/** Why a chosen run-until date can't be used, or null when it can. */
export function runUntilProblem(date: string, now: Date): string | null {
  const today = nyDate(now);
  if (date < today) return 'Choose a run-until date from today on';
  if (date > addDays(today, MAX_RUN_DAYS)) return 'Choose a run-until date within a year';
  return null;
}

export interface RunLimits {
  runUntil: Date | null;
  stopAfterFirstCycle: boolean;
}

/** Whether the run should stop now, and why, in words for the notice and history. */
export function runLimitReached(limits: RunLimits, closedCycles: number, now: Date): string | null {
  if (limits.stopAfterFirstCycle && closedCycles > 0)
    return 'Its first cycle closed, and it was set to stop after its first cycle';
  if (limits.runUntil && now.getTime() >= limits.runUntil.getTime())
    return `It reached its run-until date, ${runUntilDate(limits.runUntil)}`;
  return null;
}
