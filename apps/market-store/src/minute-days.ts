import { regularSession, samePrice, TOLERANCES } from '@tm/domain';
import type { Sql } from './db';

/**
 * The store's 1-minute bars against its own daily bars (N897): `compare --minute-days`. Each stock's
 * regular-hours minutes of a day give an open, high, low and close; beside them stands the raw daily
 * bar. It asks nobody and writes nothing.
 *
 * The two are not the same measurement: a daily bar leaves out trades that a minute bar counts, and
 * its open and close are the auctions'. So part of the days is a cent or more apart in any year. What
 * tells a wrong company or a wrong scale is a day far apart, and what tells a hole is a day on one
 * side only.
 */

/** Prices further apart than this cannot be the same day of the same share. */
export const FAR = 0.05;
/** A day apart by more than this is counted by itself: odd prints reach it, few days do. */
export const APART = 0.01;

const FIELDS = ['open', 'high', 'low', 'close'] as const;
type Field = (typeof FIELDS)[number];

export interface Prices {
  open: number;
  high: number;
  low: number;
  close: number;
}

/** A day's regular minutes; `closing` is the first price of the closing minute, where the auction prints. */
export interface MinuteDay extends Prices {
  closing: number | null;
}

/** One stock's day held by both: how far each price is off, and which are within T1 (pure). */
export function dayOff(daily: Prices, minutes: MinuteDay): { off: number; within: Field[] } {
  const offs = FIELDS.map((f) => {
    // The closing auction prints in the minute after the session: it can be the day's high or low.
    const own = minutes[f];
    const auction =
      minutes.closing === null || f === 'open'
        ? own
        : f === 'high'
          ? Math.max(own, minutes.closing)
          : f === 'low'
            ? Math.min(own, minutes.closing)
            : minutes.closing;
    const best = [own, auction].reduce((a, b) =>
      Math.abs(b - daily[f]) < Math.abs(a - daily[f]) ? b : a,
    );
    return { f, same: samePrice(best, daily[f]), off: Math.abs(best - daily[f]) / daily[f] };
  });
  return {
    off: Math.max(...offs.map((x) => x.off)),
    within: offs.filter((x) => x.same).map((x) => x.f),
  };
}

export interface YearCount {
  year: string;
  days: number;
  /** Days whose four prices are all within T1, and those with each one within. */
  all: number;
  within: Record<Field, number>;
  apart: number;
  far: number;
  dailyOnly: number;
  minutesOnly: number;
}

export interface StockCount {
  symbol: string;
  first: string | null;
  last: string | null;
  minuteDays: number;
  dailyDays: number;
  days: number;
  apart: number;
  far: number;
  dailyOnly: string[];
  minutesOnly: string[];
  worst: { day: string; off: number } | null;
}

export interface MinuteDays {
  from: string;
  to: string;
  years: YearCount[];
  stocks: StockCount[];
}

export const monthsOf = (from: string, to: string): [string, string][] => {
  const out: [string, string][] = [];
  for (let m = `${from.slice(0, 7)}-01`; m <= to;) {
    const d = new Date(`${m}T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + 1);
    const next = d.toISOString().slice(0, 10);
    out.push([m > from ? m : from, next]);
    m = next;
  }
  return out;
};

const utc = (day: string) => `${day}T00:00:00Z`;

const AT_ONCE = 6;

export async function minuteDays(
  sql: Sql,
  input: { from: string; to: string; symbols?: readonly string[] | undefined },
): Promise<MinuteDays> {
  const named = await sql<{ id: string; symbol: string }[]>`
    SELECT instrument_id AS id, symbol FROM store.instrument
     ${input.symbols ? sql`WHERE symbol IN ${sql([...input.symbols])}` : sql``}`;
  const missing = (input.symbols ?? []).filter((s) => !named.some((n) => n.symbol === s));
  if (missing.length) throw new Error(`Not in the store: ${missing.join(', ')}`);
  const stocks = new Map<string, StockCount>(
    named.map((n) => [
      n.id,
      {
        symbol: n.symbol,
        first: null,
        last: null,
        minuteDays: 0,
        dailyDays: 0,
        days: 0,
        apart: 0,
        far: 0,
        dailyOnly: [],
        minutesOnly: [],
        worst: null,
      },
    ]),
  );
  const years = new Map<string, YearCount>();
  const yearOf = (day: string): YearCount => {
    const year = day.slice(0, 4);
    const known = years.get(year);
    if (known) return known;
    const y: YearCount = {
      year,
      days: 0,
      all: 0,
      within: { open: 0, high: 0, low: 0, close: 0 },
      apart: 0,
      far: 0,
      dailyOnly: 0,
      minutesOnly: 0,
    };
    years.set(year, y);
    return y;
  };
  const ids = named.map((n) => n.id);
  const only = input.symbols ? sql`AND instrument_id IN ${sql(ids)}` : sql``;

  const month = async ([from, before]: [string, string]) => {
    const until = before > input.to ? input.to : before;
    // A partition is a month in UTC; a session never crosses into another UTC day.
    const minutes = sql<
      { id: string; day: string; o: string; h: string; l: string; c: string; closing: string }[]
    >`
      WITH m AS (
        SELECT instrument_id, ts, o, h, l, c, ts AT TIME ZONE 'America/New_York' AS ny
          FROM store.bar_1m_raw
         WHERE ts >= ${utc(from)} AND ts < ${utc(before)}
           AND ts < ${utc(input.to)}::timestamptz + interval '1 day' ${only}
      ), r AS (
        SELECT m.*, ny::date AS day, ny::time AS at,
               CASE WHEN ny::date = ANY(${earlyCloses(from, until)}::date[])
                    THEN time '13:00' ELSE time '16:00' END AS shut
          FROM m WHERE ny::time >= time '09:30' AND ny::time <= time '16:00'
      )
      SELECT instrument_id AS id, day::text AS day,
             (array_agg(o ORDER BY ts))[1] AS o,
             max(h) FILTER (WHERE at < shut) AS h, min(l) FILTER (WHERE at < shut) AS l,
             (array_agg(c ORDER BY ts DESC) FILTER (WHERE at < shut))[1] AS c,
             max(o) FILTER (WHERE at = shut) AS closing
        FROM r GROUP BY instrument_id, day
      HAVING count(*) FILTER (WHERE at < shut) > 0`;
    const daily = sql<
      { id: string; day: string; o: string; h: string; l: string; c: string }[]
    >`SELECT instrument_id AS id, day::text AS day, o, h, l, c FROM store.bar_1d_raw
       WHERE day >= ${from} AND day < ${before} AND day <= ${input.to} AND v > 0 ${only}`;
    const [ms, ds] = await Promise.all([minutes, daily]);
    const held = new Map(ds.map((d) => [`${d.id}|${d.day}`, d]));
    for (const m of ms) {
      const s = stocks.get(m.id);
      if (!s) continue;
      const y = yearOf(m.day);
      s.minuteDays += 1;
      if (s.first === null || m.day < s.first) s.first = m.day;
      if (s.last === null || m.day > s.last) s.last = m.day;
      const key = `${m.id}|${m.day}`;
      const d = held.get(key);
      if (!d) {
        s.minutesOnly.push(m.day);
        y.minutesOnly += 1;
        continue;
      }
      held.delete(key);
      const r = dayOff(
        { open: Number(d.o), high: Number(d.h), low: Number(d.l), close: Number(d.c) },
        {
          open: Number(m.o),
          high: Number(m.h),
          low: Number(m.l),
          close: Number(m.c),
          closing: m.closing === null ? null : Number(m.closing),
        },
      );
      s.dailyDays += 1;
      s.days += 1;
      y.days += 1;
      if (r.within.length === FIELDS.length) y.all += 1;
      for (const f of r.within) y.within[f] += 1;
      if (r.off > APART) {
        s.apart += 1;
        y.apart += 1;
      }
      if (r.off > FAR) {
        s.far += 1;
        y.far += 1;
      }
      if (s.worst === null || r.off > s.worst.off) s.worst = { day: m.day, off: r.off };
    }
    for (const d of held.values()) {
      const s = stocks.get(d.id);
      if (!s) continue;
      s.dailyDays += 1;
      s.dailyOnly.push(d.day);
      yearOf(d.day).dailyOnly += 1;
    }
  };
  const months = monthsOf(input.from, input.to);
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (let m = months.shift(); m; m = months.shift()) await month(m);
    }),
  );
  for (const s of stocks.values()) {
    s.dailyOnly.sort();
    s.minutesOnly.sort();
  }
  return {
    from: input.from,
    to: input.to,
    years: [...years.values()].sort((a, b) => (a.year < b.year ? -1 : 1)),
    stocks: [...stocks.values()]
      .filter((s) => input.symbols || s.minuteDays || s.dailyDays)
      .sort((a, b) => (a.symbol < b.symbol ? -1 : 1)),
  };
}

/** The days from `from` to `to` that closed at 13:00. */
export function earlyCloses(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    if (regularSession(day)?.earlyClose) out.push(day);
  }
  return out;
}

const pct = (n: number, of: number) => (of ? `${((100 * n) / of).toFixed(3)}%` : 'none');
const some = (days: readonly string[]) =>
  `${days.length}${days.length ? ` (${days[0]}${days.length > 1 ? ` to ${days.at(-1)}` : ''})` : ''}`;

export function minuteDaysText(r: MinuteDays, named: boolean): string[] {
  const top = <T>(list: readonly T[], line: (x: T) => string) =>
    list.slice(0, 20).map((x) => `  ${line(x)}`);
  const none = r.stocks.filter((s) => s.minuteDays === 0);
  const far = [...r.stocks].filter((s) => s.far).sort((a, b) => b.far - a.far);
  const dailyOnly = r.stocks
    .filter((s) => s.minuteDays && s.dailyOnly.length)
    .sort((a, b) => b.dailyOnly.length - a.dailyOnly.length);
  const minutesOnly = r.stocks
    .filter((s) => s.minutesOnly.length)
    .sort((a, b) => b.minutesOnly.length - a.minutesOnly.length);
  const line = (s: StockCount) =>
    `${s.symbol}: minutes ${s.first ?? 'none'}${s.last ? ` to ${s.last}` : ''}, ${s.days} days compared, ` +
    `${s.apart} over ${APART * 100}% apart, ${s.far} over ${FAR * 100}%, daily only ${some(s.dailyOnly)}, ` +
    `minutes only ${some(s.minutesOnly)}` +
    (s.worst ? `, most apart ${(100 * s.worst.off).toFixed(2)}% on ${s.worst.day}` : '');
  return [
    `1-minute bars against the store's own daily bars, ${r.from} to ${r.to}, regular hours, raw ` +
      `prices (T1: the larger of $${TOLERANCES.t1.priceAbs} and ${TOLERANCES.t1.priceRel * 100}%).`,
    ...r.years.map(
      (y) =>
        `${y.year}: ${y.days} stock-days, all four prices within T1 ${pct(y.all, y.days)} ` +
        `(${FIELDS.map((f) => `${f} ${pct(y.within[f], y.days)}`).join(', ')}); ` +
        `over ${APART * 100}% apart ${y.apart} (${pct(y.apart, y.days)}), over ${FAR * 100}% ${y.far}; ` +
        `daily only ${y.dailyOnly}, minutes only ${y.minutesOnly}`,
    ),
    ...(named
      ? r.stocks.map(line)
      : [
          `Stocks with daily bars and no minutes at all: ${none.length}`,
          ...top(none, (s) => `${s.symbol}: ${some(s.dailyOnly)}`),
          `Stocks with days over ${FAR * 100}% apart: ${far.length}`,
          ...top(far, line),
          `Stocks with days in the daily bars only: ${dailyOnly.length}`,
          ...top(dailyOnly, (s) => `${s.symbol}: ${some(s.dailyOnly)}`),
          `Stocks with days in the minutes only: ${minutesOnly.length}`,
          ...top(minutesOnly, (s) => `${s.symbol}: ${some(s.minutesOnly)}`),
        ]),
  ];
}

export function minuteDaysCsv(r: MinuteDays): string {
  const rows = r.stocks.map((s) =>
    [
      s.symbol,
      s.first ?? '',
      s.last ?? '',
      s.minuteDays,
      s.dailyDays,
      s.days,
      s.apart,
      s.far,
      s.dailyOnly.length,
      s.minutesOnly.length,
      s.worst?.day ?? '',
      s.worst ? s.worst.off.toFixed(6) : '',
      s.dailyOnly.slice(0, 50).join(' '),
      s.minutesOnly.slice(0, 50).join(' '),
    ].join(','),
  );
  return [
    'symbol,first_minute_day,last_minute_day,minute_days,daily_days,compared,over_1pct,over_5pct,daily_only,minutes_only,worst_day,worst_off,daily_only_days,minutes_only_days',
    ...rows,
    '',
  ].join('\n');
}
