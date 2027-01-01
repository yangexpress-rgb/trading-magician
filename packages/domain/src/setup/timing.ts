import { z } from 'zod';

/**
 * The Studio's job times the owner sets on Patterns › Setup (N949, ADR 0239; Yong, Dec 30 2026:
 * "I can switch to 2am, 3am, etc."). Jobs that depend on each other move as one group with one
 * time, so a later step can never be set before the step it needs:
 *
 * - Evening prices: the session's daily bars read a second time once after-hours trades are in,
 *   then the daily features of the stocks whose bars changed, then every day's ranks.
 * - Night prices: the market store's night update (its price check inside it), then Pattern Lab's
 *   copy of the store's prices with its features and ranks, then the hourly, 5- and 1-minute
 *   tables' refresh, which may start until `intradayUntil`.
 * - Discovery: how many runs work side by side.
 *
 * The outlook's three runs (9:10 AM, 3:50 PM, 4:31 PM) are not here: its models learned from data
 * taken at those times, so they stay as they are (coordinator for Yong, Dec 30 2026).
 *
 * Times are New York wall-clock times, "HH:MM". A night is read from noon to noon, so 2:00 AM comes
 * after 8:15 PM of the evening before. The Studio reads the setting with each check-in (hello),
 * keeps the last one it read in its folder, and uses the defaults when it has none.
 */

export const Clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time as HH:MM');

export const StudioTiming = z.object({
  eveningAt: Clock,
  nightAt: Clock,
  intradayUntil: Clock,
  discoverySlots: z.number().int().min(1).max(4),
});
export type StudioTiming = z.infer<typeof StudioTiming>;

export const STUDIO_TIMING_DEFAULTS: StudioTiming = {
  eveningAt: '20:15',
  nightAt: '22:00',
  intradayUntil: '05:00',
  discoverySlots: 4,
};

/**
 * The limits, from the Studio's measured times (Dec 25-29 2026): the second read to ranks done
 * took 25-46 min; the night update 53-65 min, starting up to 30 min after its time (the store's
 * agent ticks every 30 min), Pattern Lab's copy and its ranks up to 92 min after; one failed try
 * costs about an hour more. So a night started by 3:00 AM is done before 8:15 AM, when the 9:10
 * outlook's morning window begins, even on a bad night.
 */
export const STUDIO_TIMING_LIMITS = {
  /** After-hours trading ends at 8:00 PM; the day's volume is final a few minutes later. */
  eveningFrom: '20:05',
  /** The read comes before the night, as it always has: the copy then follows the read. */
  eveningBeforeNightMin: 60,
  /** After the evening read and before the store's agent would find the night begun. */
  nightFrom: '21:05',
  nightTo: '03:00',
  /** A refresh may start until this; it must leave the night's chain time to reach it. */
  intradayAfterNightMin: 120,
  intradayTo: '07:30',
} as const;

const toMinutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));

/** Minutes after noon (0 to 1439): orders the times of one night, evening before morning. */
export function nightMinute(clock: string): number {
  return (toMinutes(clock) - 720 + 1440) % 1440;
}

/** New York's wall-clock time of an instant, "HH:MM". */
export function nyClockOf(now: Date | number): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(typeof now === 'number' ? new Date(now) : now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return `${part('hour')}:${part('minute')}`;
}

/** Whether `clock` falls in [from, to) of one night (noon to noon). */
export function inNightWindow(clock: string, from: string, to: string): boolean {
  const m = nightMinute(clock);
  return m >= nightMinute(from) && m < nightMinute(to);
}

/** The time `minutes` after `clock`, "HH:MM", around midnight. */
export function clockPlus(clock: string, minutes: number): string {
  const m = (((toMinutes(clock) + minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/** "8:15 PM", "2:00 AM". */
export function clockText(clock: string): string {
  const h = Number(clock.slice(0, 2));
  const m = clock.slice(3, 5);
  return `${h % 12 === 0 ? 12 : h % 12}:${m} ${h < 12 ? 'AM' : 'PM'}`;
}

/** Why a setting can't be saved, in plain lines; empty when it can. */
export function timingProblems(t: StudioTiming): string[] {
  const L = STUDIO_TIMING_LIMITS;
  const out: string[] = [];
  const evening = nightMinute(t.eveningAt);
  const night = nightMinute(t.nightAt);
  const until = nightMinute(t.intradayUntil);
  if (evening < nightMinute(L.eveningFrom))
    out.push(
      `Evening prices can start at ${clockText(L.eveningFrom)} at the earliest: after-hours trading ends at 8:00 PM.`,
    );
  if (night < nightMinute(L.nightFrom) || night > nightMinute(L.nightTo))
    out.push(
      `Night prices can start from ${clockText(L.nightFrom)} to ${clockText(L.nightTo)}, so that even a bad night is done before 8:15 AM.`,
    );
  if (night - evening < L.eveningBeforeNightMin)
    out.push(
      `Evening prices must start at least ${L.eveningBeforeNightMin} minutes before night prices: the night's copy follows the evening read.`,
    );
  if (until - night < L.intradayAfterNightMin)
    out.push(
      `The intraday refresh must be allowed to start until at least ${L.intradayAfterNightMin / 60} hours after night prices start: it comes after the store update and the copy.`,
    );
  if (until > nightMinute(L.intradayTo))
    out.push(
      `The intraday refresh can start until ${clockText(L.intradayTo)} at the latest, so it is done before the morning outlook.`,
    );
  return out;
}

/** The setting as stored or sent; anything missing or out of its limits reads as the default. */
export function readStudioTiming(value: unknown): StudioTiming {
  const parsed = StudioTiming.partial().safeParse(value ?? {});
  const d = parsed.success ? parsed.data : {};
  const D = STUDIO_TIMING_DEFAULTS;
  const t: StudioTiming = {
    eveningAt: d.eveningAt ?? D.eveningAt,
    nightAt: d.nightAt ?? D.nightAt,
    intradayUntil: d.intradayUntil ?? D.intradayUntil,
    discoverySlots: d.discoverySlots ?? D.discoverySlots,
  };
  return timingProblems(t).length ? STUDIO_TIMING_DEFAULTS : t;
}

/**
 * When the store's update must have finished on a trading day (the store_update_late alert): 6 AM,
 * or 3 hours after night prices start when that is later (one failed try fits), at most 8:15 AM.
 */
export function storeUpdateDueAt(t: StudioTiming): string {
  const due = clockPlus(t.nightAt, 180);
  if (nightMinute(due) <= nightMinute('06:00')) return '06:00';
  return nightMinute(due) >= nightMinute('08:15') ? '08:15' : due;
}

/** The groups in plain words for the Setup tab: what each one runs, in order. */
export const STUDIO_TIMING_GROUPS = [
  {
    key: 'evening',
    name: 'Evening prices',
    steps: [
      "The session's daily bars read a second time, once after-hours trades are in",
      'Daily features of the stocks whose bars changed',
      "Every day's ranks; discovery runs that waited then start",
    ],
    jobs: ['studio.lab-second-read'],
  },
  {
    key: 'night',
    name: 'Night prices',
    steps: [
      "The market store's night update, with its price check",
      "Pattern Lab's copy of the store's prices, then its features and ranks",
      'The hourly, 5-minute and 1-minute tables refreshed',
      'Beside them, the night’s option prices and chains',
    ],
    jobs: [
      'store.nightly',
      'store.price-check',
      'studio.lab-copy',
      'studio.intraday-refresh',
      'store.night-options',
    ],
  },
  {
    key: 'discovery',
    name: 'Discovery',
    steps: ['Discovery runs side by side'],
    jobs: ['studio.discovery'],
  },
] as const;
