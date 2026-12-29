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
 * 08:40–09:30 (the pre-open run at 09:10) and 15:20–16:51 (the overnight number at 15:50 and the
 * outcome at 16:31; 12:20–13:51 on a half day).
 *
 * These windows still keep Pattern Lab's runs, its copy and the nightly refresh clear. Back tests
 * follow the narrower rule below (N947).
 */

const MIN = 60_000;

/** Minutes from the session's open (`open`) or close (`close`) at which each window starts and ends. */
export const OUTLOOK_WINDOWS = [
  { name: 'pre-open outlook', from: ['open', -50], to: ['open', 0] },
  { name: 'overnight outlook and outcome', from: ['close', -40], to: ['close', 51] },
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

/**
 * Back tests around the afternoon runs (N947, owner 2026-12-29): a back test of a few stocks
 * takes 2 to 6 seconds on the Studio (S00507's 1-minute runs on Dec 29), the overnight number is
 * frozen within a second of 15:50, and the outcome was sent at 16:32:53 after starting at 16:31.
 * So in the afternoon a back test stops only for a few minutes around each run:
 *
 * - quiet 15:45–16:00 (the 15:50 run, tried again until the close) and 16:26–16:46 (the 16:31
 *   outcome, measured at about 2 minutes, with room for its two-minute retries); a back test
 *   still running then is stopped and handed back, as before;
 * - none is claimed in the 5 minutes before either;
 * - from 15:00 to 16:51 outside those, only short back tests are claimed (`shortOnly` in the
 *   claim; the cloud skips runs of more than 10 stocks, group runs and options runs).
 *
 * The morning stays as it was: nothing claimed from 08:20, quiet 08:40–09:30. Half days follow
 * the close (12:45–13:00 and 13:26–13:46, short only from 12:00).
 */
export const BACKTEST_QUIET_WINDOWS = [
  { name: 'pre-open outlook', from: ['open', -50], to: ['open', 0], clearBeforeMin: 20 },
  { name: 'overnight number', from: ['close', -15], to: ['close', 0], clearBeforeMin: 5 },
  { name: 'outcome', from: ['close', 26], to: ['close', 46], clearBeforeMin: 5 },
] as const;

/** Around the afternoon runs only short back tests are claimed (15:00–16:51). */
export const BACKTEST_SHORT_ONLY = { from: ['close', -60], to: ['close', 51] } as const;

interface QuietWindow extends OutlookWindow {
  clearBeforeMin: number;
}

function sessionAt(day: string) {
  const session = regularSession(day);
  if (!session) return undefined;
  return (edge: 'open' | 'close', minutes: number) =>
    Date.parse(edge === 'open' ? session.open : session.close) + minutes * MIN;
}

/** The day's quiet windows for back tests (empty on a day the market is shut). */
export function backtestQuietWindows(day: string): QuietWindow[] {
  const at = sessionAt(day);
  if (!at) return [];
  return BACKTEST_QUIET_WINDOWS.map((w) => ({
    name: w.name,
    from: at(w.from[0], w.from[1]),
    to: at(w.to[0], w.to[1]),
    clearBeforeMin: w.clearBeforeMin,
  }));
}

/** The quiet window open at `now`, if any: a back test running then is handed back. */
export function backtestQuietAt(now: Date): OutlookWindow | undefined {
  const t = now.getTime();
  const open = backtestQuietWindows(nyDate(now)).find((w) => t >= w.from && t < w.to);
  return open ? { name: open.name, from: open.from, to: open.to } : undefined;
}

/**
 * Whether a back test may be claimed now: `blocked` says why not (inside a quiet window or just
 * before one); else `shortOnly` is true near the afternoon runs.
 */
export function backtestClaimGate(now: Date): { blocked?: string; shortOnly: boolean } {
  const t = now.getTime();
  const day = nyDate(now);
  const near = backtestQuietWindows(day).find(
    (w) => t >= w.from - w.clearBeforeMin * MIN && t < w.to,
  );
  if (near)
    return {
      blocked:
        t >= near.from ? `inside the ${near.name} window` : `the ${near.name} window opens soon`,
      shortOnly: false,
    };
  const at = sessionAt(day);
  const shortOnly =
    !!at &&
    t >= at(BACKTEST_SHORT_ONLY.from[0], BACKTEST_SHORT_ONLY.from[1]) &&
    t < at(BACKTEST_SHORT_ONLY.to[0], BACKTEST_SHORT_ONLY.to[1]);
  return { shortOnly };
}
