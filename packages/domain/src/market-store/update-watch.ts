import { addDays, isTradingDay, NYSE_ZONE, nyDate } from '../market/calendar';
import {
  nightMinute,
  STUDIO_TIMING_DEFAULTS,
  storeUpdateDueAt,
  type StudioTiming,
} from '../setup/timing';
import { zonedWallTimeToIso } from '../time';

/**
 * When the Mac Studio store's nightly update must have finished (N892, ADR 0223): it starts at
 * 10 PM New York every night, and by 6 AM of a trading day the prices of the session before must
 * be in, because the 9:10 AM index outlook reads them.
 */
export const STORE_NIGHT_FROM = '22:00';
export const STORE_UPDATE_DUE = '06:00';

export interface StoreNight {
  /** The trading day whose 6 AM last passed. */
  day: string;
  /** When its night began, as a UTC ISO instant: an update that finished before is an older one. */
  from: string;
  /** The last session before that day: the prices the update must hold. */
  through: string;
}

const instant = (day: string, time: string) =>
  new Date(zonedWallTimeToIso(`${day}T${time}`, NYSE_ZONE) ?? '').toISOString();

const tradingDayBefore = (day: string) => {
  let d = addDays(day, -1);
  while (!isTradingDay(d)) d = addDays(d, -1);
  return d;
};

/**
 * The night whose update was due last; between trading days it stays the one before. The owner
 * may move the night's start (N949): a start after midnight belongs to the evening before, and
 * the due time moves with it (`storeUpdateDueAt`).
 */
export function storeNightDue(
  now: Date,
  timing: StudioTiming = STUDIO_TIMING_DEFAULTS,
): StoreNight {
  const due = storeUpdateDueAt(timing);
  const today = nyDate(now);
  const day =
    isTradingDay(today) && now.getTime() >= Date.parse(instant(today, due))
      ? today
      : tradingDayBefore(today);
  // Before noon on the clock is after midnight of the night, so on the morning of `day` itself.
  const afterMidnight = nightMinute(timing.nightAt) >= nightMinute('00:00');
  return {
    day,
    from: instant(afterMidnight ? day : addDays(day, -1), timing.nightAt),
    through: tradingDayBefore(day),
  };
}
