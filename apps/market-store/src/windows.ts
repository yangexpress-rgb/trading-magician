import {
  addDays,
  isEarlyClose,
  isTradingDay,
  NYSE_ZONE,
  nyDate,
  zonedWallTimeToIso,
} from '@tm/domain';
import type { Clock } from './rate-limit';

/**
 * The outlook run windows (New York) in which the store sends no request, to
 * the vendor or for a copy from Railway (owner's checks, 2026-12-24; N835):
 * 08:40–09:30, 15:20–16:51 (12:20–13:51 on NYSE half days) and 21:00–21:50. The updater and the backfill pause at
 * the start of a window and resume at its end.
 *
 * The windows are kept on trading days only (owner's change, 2026-12-25; N858): the outlook runs on
 * no other day, and a holiday's pauses held an update up for 90 minutes. Trading days and half days
 * come from the app's NYSE calendar.
 */

export interface Window {
  name: 'pre-open' | 'pre-close' | 'evening';
  /** UTC epoch ms, inclusive. */
  start: number;
  /** UTC epoch ms, exclusive. */
  end: number;
}

const at = (date: string, hhmm: string): number => {
  const iso = zonedWallTimeToIso(`${date}T${hhmm}`, NYSE_ZONE);
  if (!iso) throw new Error(`No New York time for ${date} ${hhmm}`);
  return Date.parse(iso);
};

/** The windows of one New York calendar date; none when the market is closed all day. */
export function windowsOn(date: string): Window[] {
  if (!isTradingDay(date)) return [];
  const half = isEarlyClose(date);
  return [
    { name: 'pre-open', start: at(date, '08:40'), end: at(date, '09:30') },
    half
      ? { name: 'pre-close', start: at(date, '12:20'), end: at(date, '13:51') }
      : { name: 'pre-close', start: at(date, '15:20'), end: at(date, '16:51') },
    { name: 'evening', start: at(date, '21:00'), end: at(date, '21:50') },
  ];
}

/** The window `t` falls in, if any. */
export function windowAt(t: number): Window | undefined {
  const date = nyDate(new Date(t));
  return windowsOn(date).find((w) => t >= w.start && t < w.end);
}

/** The next window starting after `t`, over a weekend and its holidays. */
export function nextWindow(t: number): Window {
  const date = nyDate(new Date(t));
  for (let i = 0; i <= 7; i += 1) {
    const w = windowsOn(addDays(date, i)).find((x) => x.start > t);
    if (w) return w;
  }
  throw new Error('No outlook window in the next week');
}

export class WindowGuard {
  /** Windows waited out, for the run log. */
  pauses = 0;

  constructor(
    private readonly clock: Clock,
    private readonly log: (line: string) => void = () => {},
    /** Tests and `check-key` turn it off; the updater and backfill never do. */
    readonly enabled = true,
  ) {}

  /** Returns at once outside a window; inside one, waits until it ends. */
  async clear(): Promise<void> {
    if (!this.enabled) return;
    for (;;) {
      const now = this.clock.now();
      const w = windowAt(now);
      if (!w) return;
      this.pauses += 1;
      this.log(
        `Paused for the ${w.name} outlook window until ${new Date(w.end).toISOString()} (no requests).`,
      );
      await this.clock.sleep(w.end - now + 1_000);
    }
  }
}

/**
 * The next nightly run: 22:00 New York, after the evening window. Used by the
 * LaunchAgent's calendar and by `update --wait`.
 */
export function nextNightly(t: number): number {
  const date = nyDate(new Date(t));
  const today = at(date, '22:00');
  return today > t ? today : at(addDays(date, 1), '22:00');
}
