import { nyDate, regularSession } from '@tm/domain';

/**
 * When the Mac Studio keeps clear of back tests (N817): the index outlook's windows on a
 * trading day, New York time. The outlook is the Studio's first job (ADR 0222, the release
 * times); a back test competes with it for the same process and the same cores, so:
 *
 * - a back test is never claimed inside a window or in the 20 minutes before one, and
 * - a back test still running when a window opens is stopped and handed back to the queue
 *   (its attempt is not counted), to start again after the window.
 *
 * The companion runs at one priority for all its work (ADR 0220: the LaunchAgent's
 * `Interactive` applies to the whole process), so there is no lower priority to drop a back
 * test to; stopping it is the only rule that never risks an outlook run.
 *
 * Windows, from the session's own open and close (so half days and clock changes follow):
 * 08:40–09:30 (the pre-open run at 09:10), 15:20–16:51 (the overnight number at 15:50 and the
 * outcome at 16:31; 12:20–13:51 on a half day) and 21:00–21:50 (the evening snapshot at 21:30).
 */

const MIN = 60_000;

/** Minutes from the session's open (`open`) or close (`close`) at which each window starts and ends. */
export const OUTLOOK_WINDOWS = [
  { name: 'pre-open outlook', from: ['open', -50], to: ['open', 0] },
  { name: 'overnight outlook and outcome', from: ['close', -40], to: ['close', 51] },
  { name: 'evening outlook', from: ['open', 690], to: ['open', 740] },
] as const;

/** No back test is claimed this long before a window opens. */
export const CLAIM_CLEAR_BEFORE_MIN = 20;

export interface OutlookWindow {
  name: string;
  from: number;
  to: number;
}

/** The day's outlook windows (empty on a day the market is shut). */
export function outlookWindows(day: string): OutlookWindow[] {
  const session = regularSession(day);
  if (!session) return [];
  const at = (edge: 'open' | 'close', minutes: number) =>
    Date.parse(edge === 'open' ? session.open : session.close) + minutes * MIN;
  return OUTLOOK_WINDOWS.map((w) => ({
    name: w.name,
    from: at(w.from[0], w.from[1]),
    to: at(w.to[0], w.to[1]),
  }));
}

/** The window open at `now`, if any. */
export function windowAt(now: Date): OutlookWindow | undefined {
  const t = now.getTime();
  return outlookWindows(nyDate(now)).find((w) => t >= w.from && t < w.to);
}

/**
 * Why a back test may not be claimed now: inside a window, or within 20 minutes before one.
 * Undefined when it may.
 */
export function claimBlocked(now: Date): string | undefined {
  const t = now.getTime();
  const near = outlookWindows(nyDate(now)).find(
    (w) => t >= w.from - CLAIM_CLEAR_BEFORE_MIN * MIN && t < w.to,
  );
  if (!near) return undefined;
  return t >= near.from ? `inside the ${near.name} window` : `the ${near.name} window opens soon`;
}
