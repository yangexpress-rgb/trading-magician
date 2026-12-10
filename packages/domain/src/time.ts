/**
 * Timestamps are stored in UTC and shown in the user's chosen zone (Design v1.0 §5.1).
 * Every time of day names its zone ("10:30 AM PST"); a date alone does not (N676).
 */
export interface DisplayPreferences {
  timeZone: string;
  locale: string;
}

/**
 * The zone's short name at that instant: "ET", "PT", "CT", "UTC", or "GMT+8"
 * where no short letters exist (N676; Yong 2026-12-10: Eastern is "ET").
 */
export function zoneName(instant: Date | string | number, prefs: DisplayPreferences): string {
  const date = instant instanceof Date ? instant : new Date(instant);
  if (prefs.timeZone === 'UTC' || prefs.timeZone === 'Etc/UTC') return 'UTC';
  const part = (locale: string, style: 'shortGeneric' | 'short') =>
    new Intl.DateTimeFormat(locale, { timeZone: prefs.timeZone, timeZoneName: style })
      .formatToParts(date)
      .find((p) => p.type === 'timeZoneName')?.value;
  const generic = part('en-US', 'shortGeneric');
  if (generic && /^[A-Z]{1,5}$/.test(generic)) return generic;
  return part('en-US', 'short') ?? prefs.timeZone;
}

export function formatDateTime(
  instant: Date | string | number,
  prefs: DisplayPreferences,
  options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' },
): string {
  const date = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(date.getTime())) throw new RangeError('Invalid date');
  const styled = options.dateStyle !== undefined || options.timeStyle !== undefined;
  const showsTime = styled ? options.timeStyle !== undefined : options.hour !== undefined;
  // N676: a time of day always names its zone, the same short way everywhere.
  const rest: Intl.DateTimeFormatOptions = { ...options };
  delete rest.timeZoneName;
  const own: Intl.DateTimeFormatOptions =
    options.timeStyle === 'long' || options.timeStyle === 'full'
      ? { ...rest, timeStyle: 'medium' }
      : rest;
  const text = new Intl.DateTimeFormat(prefs.locale, { ...own, timeZone: prefs.timeZone }).format(
    date,
  );
  return showsTime ? `${text} ${zoneName(date, prefs)}` : text;
}

/** A time of day in the user's zone, zone named: "9:32 AM PST". */
export function formatClock(
  instant: Date | string | number,
  prefs: DisplayPreferences,
  seconds = false,
): string {
  return formatDateTime(instant, prefs, {
    hour: 'numeric',
    minute: '2-digit',
    ...(seconds ? { second: '2-digit' as const } : {}),
  });
}

/** Like formatDateTime but always names the zone, for times users act on. */
export function formatDateTimeWithZone(instant: Date | string | number, prefs: DisplayPreferences) {
  return formatDateTime(instant, prefs, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function isValidTimeZone(zone: string): boolean {
  if (offsetFormatters.has(zone)) return true;
  try {
    offsetFormatter(zone);
    return true;
  } catch {
    return false;
  }
}

// Building a formatter is far slower than using one, and the back tester converts
// thousands of session times, so formatters are kept per zone.
const offsetFormatters = new Map<string, Intl.DateTimeFormat>();
function offsetFormatter(zone: string): Intl.DateTimeFormat {
  let f = offsetFormatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    offsetFormatters.set(zone, f);
  }
  return f;
}

/** Offset of `zone` from UTC at `instant`, in minutes (e.g. -240 for New York in summer). */
export function zoneOffsetMinutes(instant: Date, zone: string): number {
  const parts = offsetFormatter(zone).formatToParts(instant);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / 60_000);
}

const pad = (n: number) => String(Math.abs(n)).padStart(2, '0');

function formatOffset(minutes: number): string {
  return `${minutes < 0 ? '-' : '+'}${pad(Math.trunc(minutes / 60))}:${pad(minutes % 60)}`;
}

/**
 * Converts a wall-clock time in `zone` ("2027-01-15T09:30") to ISO 8601 with an
 * explicit offset ("2027-01-15T09:30:00-05:00"), so stored times always carry
 * their zone (§6.8). In a DST gap the time moves forward by the gap; in an
 * overlap the earlier instant wins. Returns undefined for malformed input.
 */
export function zonedWallTimeToIso(local: string, zone: string): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local);
  if (!m || !isValidTimeZone(zone)) return undefined;
  const [y = 0, mo = 1, d = 1, h = 0, mi = 0, s = 0] = m.slice(1).map((v) => Number(v ?? 0));
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  if (Number.isNaN(wall)) return undefined;
  // Around a DST change the zone has two offsets. Prefer the earliest instant whose
  // offset matches; in a gap no offset matches, so use the one before the change.
  const before = zoneOffsetMinutes(new Date(wall - 86_400_000), zone);
  const after = zoneOffsetMinutes(new Date(wall + 86_400_000), zone);
  const candidates = [...new Set([before, after])]
    .map((o) => wall - o * 60_000)
    .filter((t) => wall - zoneOffsetMinutes(new Date(t), zone) * 60_000 === t)
    .sort((a, b) => a - b);
  const instant = new Date(candidates[0] ?? wall - before * 60_000);
  const offset = zoneOffsetMinutes(instant, zone);
  const shown = isoToZonedWallTime(instant.toISOString(), zone);
  return `${shown ?? local}:${pad(instant.getUTCSeconds())}${formatOffset(offset)}`;
}

/** The wall-clock time ("YYYY-MM-DDTHH:mm") of an instant in `zone`, for date-time inputs. */
export function isoToZonedWallTime(iso: string, zone: string): string | undefined {
  const t = Date.parse(iso);
  if (Number.isNaN(t) || !isValidTimeZone(zone)) return undefined;
  const local = new Date(t + zoneOffsetMinutes(new Date(t), zone) * 60_000);
  return local.toISOString().slice(0, 16);
}
