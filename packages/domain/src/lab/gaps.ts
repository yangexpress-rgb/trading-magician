import { tradingDaysBetween } from '../market/calendar';

/**
 * Long gaps in an instrument's daily bars (owner, 2026-12-21; ADR 0210 item 7).
 *
 * Tickers are reused: EMC's bars stop in September 2016 when Dell bought it and
 * start again in May 2023 as a fund. Labels look forward by bar position, so the
 * old company's last days were labelled with the new security's prices. A gap of
 * more than `LAB_LONG_GAP_SESSIONS` sessions without a bar ends the window.
 */
export const LAB_LONG_GAP_SESSIONS = 20;

/** Shorter than this in calendar days, a step cannot miss that many sessions. */
const MIN_CALENDAR_DAYS = LAB_LONG_GAP_SESSIONS + 1;
const DAY_MS = 86_400_000;

/** Whether more than 20 sessions between two consecutive bars have no bar. */
export function isLongGap(before: string, after: string): boolean {
  if ((Date.parse(after) - Date.parse(before)) / DAY_MS <= MIN_CALENDAR_DAYS) return false;
  return tradingDaysBetween(before, after) - 1 > LAB_LONG_GAP_SESSIONS;
}

/**
 * For each bar, the index of the last bar before the next long gap: the bar
 * itself when the gap follows it, the series' length when no gap follows. A
 * window from bar t to bar e crosses a long gap exactly when `gaps[t] < e`.
 */
export function longGapsAhead(days: readonly string[]): Int32Array {
  const out = new Int32Array(days.length);
  let next = days.length;
  for (let i = days.length - 1; i >= 0; i--) {
    if (i + 1 < days.length && isLongGap(days[i] as string, days[i + 1] as string)) next = i;
    out[i] = next;
  }
  return out;
}
