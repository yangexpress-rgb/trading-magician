import { DOUBLED_DIVIDENDS } from '@tm/alpaca';
import { addDays, type MarketStorePriceCheck } from '@tm/domain';
import type { Sql } from './db';
import { jumps } from './jumps';
import { earlyCloses, monthsOf } from './minute-days';

/**
 * Prices the feed itself has wrong (N917): `compare --false-prices`, and every night over the last
 * days. The other checks ask whether the store holds what Alpaca serves; this one asks whether it can
 * be true, from the store's own minute bars, auctions and dividends. The kinds are the ones the check
 * of all stored prices on 2026-12-27 found (N915, N916, N905). It asks nobody and changes nothing: a
 * new case goes into the lists of @tm/alpaca by hand, for the app and the store alike.
 */

/** A close further than this from the closing auction and the last minute, */
export const CLOSE_OFF = 0.01;
/** which are no further than this from each other. */
export const CLOSE_AGREE = 0.01;
/** A high or low further than this beyond every minute of the day, */
export const RANGE_OFF = 0.05;
/** on a day with at least this many regular minutes (half a session). */
export const RANGE_MINUTES = 195;
/** A payment counts as taken off twice where the step holds this much of it a second time. */
const AGAIN = 0.5;
/** Two payments of one size that were both made on one day. */
const BOTH_PAID = new Set(['CHRD 2023-11-13', 'F 2025-02-18', 'HST 2026-12-31']);
/** Days before the last one that the nightly check looks at. */
export const FALSE_PRICE_DAYS = 14;
export const FALSE_PRICES_MAX = 100;

export type FalsePrices = NonNullable<MarketStorePriceCheck['falsePrices']>;
export type FalsePrice = FalsePrices['found'][number];

export interface PriceDayFigures {
  o: number;
  h: number;
  l: number;
  c: number;
  /** The listing exchange's closing print, null where there is none. */
  print: number | null;
  /** The highest and lowest closing print of any exchange. */
  topPrint?: number | null;
  bottomPrint?: number | null;
  /** The last regular minute's close. */
  last: number | null;
  /** The range of every minute of the day, the hours before and after included. */
  top: number;
  bottom: number;
  /** Regular minutes held. */
  minutes: number;
}

const six = (x: number) => Number(x.toFixed(6));

/** What is false on one stock-day, with how many times off it is (pure). */
export function falseOn(d: PriceDayFigures): { kind: 'close' | 'high' | 'low'; off: number }[] {
  const out: { kind: 'close' | 'high' | 'low'; off: number }[] = [];
  const apart = (a: number, b: number) => Math.abs(a / b - 1);
  if (
    d.print !== null &&
    d.last !== null &&
    apart(d.print, d.last) <= CLOSE_AGREE &&
    apart(d.c, d.print) > CLOSE_OFF &&
    apart(d.c, d.last) > CLOSE_OFF
  )
    out.push({ kind: 'close', off: six(d.c / d.print) });
  if (d.minutes >= RANGE_MINUTES) {
    const top = Math.max(d.top, d.topPrint ?? d.print ?? 0);
    const bottom = Math.min(d.bottom, d.bottomPrint ?? d.print ?? Infinity);
    if (d.h / top > 1 + RANGE_OFF) out.push({ kind: 'high', off: six(d.h / top) });
    if (bottom / d.l > 1 + RANGE_OFF) out.push({ kind: 'low', off: six(bottom / d.l) });
  }
  return out;
}

/**
 * The part of the price that payments listed more than once are, where the step of the ex-date takes
 * them off more than once; null where it does not. Another payment of the day counts once: Viper's
 * base and variable dividends of 2023-03-02 were each listed twice (pure).
 */
export function paidAgain(d: {
  /** Each payment of the day once, and those listed more than once, as parts of the close before. */
  each: readonly number[];
  again: readonly number[];
  step: number;
}): number | null {
  const taken = (parts: readonly number[]) => parts.reduce((sum, x) => sum - Math.log(1 - x), 0);
  if (!(d.step > 0) || d.each.some((x) => x >= 1)) return null;
  const more = -Math.log(d.step) - taken(d.each);
  return more > AGAIN * taken(d.again) ? six(d.again.reduce((sum, x) => sum + x, 0)) : null;
}

/** Days before the first one that also tell where a stock is listed. */
const HOME_DAYS = 90;
const AT_ONCE = 4;

export async function falsePrices(
  sql: Sql,
  input: { from: string; to: string; symbols?: readonly string[] | undefined },
): Promise<FalsePrice[]> {
  const only = input.symbols
    ? sql`AND instrument_id IN (SELECT instrument_id FROM store.instrument
                                 WHERE symbol IN ${sql([...input.symbols])})`
    : sql``;
  const member = (day: ReturnType<typeof sql>) => sql`EXISTS (
    SELECT 1 FROM store.membership_period p
     WHERE p.symbol = i.symbol AND p.from_date <= ${day}
       AND (p.to_date IS NULL OR p.to_date > ${day}))`;
  // What was set apart when a company's days were joined is read by nobody (sources --apply).
  const read = sql`(i.in_scope OR i.ticker_of IS NOT NULL)`;
  const found: FalsePrice[] = [];

  // The closing print is the listing exchange's own: the one that prints condition 6 for the stock in
  // the month, else in the days asked for with the quarter before (Nasdaq's codes T and Q are one).
  // Another exchange's can be larger on a thin stock and prices nothing: Arca's 200 shares of ABX on
  // 2023-07-19 against Nasdaq's 101. A stock that no exchange prints a 6 for is right when its close
  // is any exchange's print.
  const prints = (days: ReturnType<typeof sql>) => sql`
    SELECT u.instrument_id, u.day, x->>'c' AS c, (x->>'p')::numeric AS p, (x->>'s')::numeric AS s,
           CASE x->>'x' WHEN 'T' THEN 'Q' ELSE x->>'x' END AS x
      FROM store.auction_1d_raw u,
           jsonb_array_elements(CASE WHEN jsonb_typeof(u.close_prints) = 'array'
                                     THEN u.close_prints ELSE '[]'::jsonb END) x
     WHERE ${days} ${only} AND x->>'c' IN ('6', 'M') AND (x->>'p')::numeric > 0`;
  const homes = (from: ReturnType<typeof sql>) => sql`
    SELECT instrument_id, mode() WITHIN GROUP (ORDER BY x) AS x
      FROM ${from} WHERE c = '6' GROUP BY instrument_id`;
  const home = await sql<{ id: string; x: string }[]>`
    SELECT instrument_id AS id, x FROM (${homes(
      sql`(${prints(sql`day >= ${addDays(input.from, -HOME_DAYS)} AND day <= ${input.to}`)}) p`,
    )}) h`;

  const month = async ([from, before]: [string, string]) => {
    // A New York day's minutes end by 01:00 UTC of the next.
    const rows = await sql<({ symbol: string; day: string; member: boolean } & PriceDayFigures)[]>`
      WITH m AS (
        SELECT instrument_id, ts, h, l, c, (ts AT TIME ZONE 'America/New_York') AS ny
          FROM store.bar_1m_raw
         WHERE ts >= ${`${from}T00:00:00Z`} AND ts < ${`${before}T06:00:00Z`} ${only}
      ), r AS (
        SELECT instrument_id, ny::date AS day, ts, h, l, c,
               ny::time >= time '09:30' AND ny::time <
                 CASE WHEN ny::date = ANY(${earlyCloses(from, before)}::date[])
                      THEN time '13:00' ELSE time '16:00' END AS regular
          FROM m
      ), a AS (
        SELECT instrument_id, day, max(h) AS top, min(l) AS bottom,
               count(*) FILTER (WHERE regular)::int AS minutes,
               (array_agg(c ORDER BY ts DESC) FILTER (WHERE regular))[1] AS last
          FROM r GROUP BY instrument_id, day
      ), p AS (${prints(sql`day >= ${from} AND day < ${before}`)}), home AS (
        SELECT instrument_id, coalesce(m.x, w.x) AS x
          FROM (${homes(sql`p`)}) m
          FULL JOIN unnest(${home.map((r) => r.id)}::bigint[], ${home.map((r) => r.x)}::text[])
                 AS w (instrument_id, x) USING (instrument_id)
      ), q AS (
        SELECT p.instrument_id, p.day, max(p.p) AS top, min(p.p) AS bottom,
               (array_agg(p.p ORDER BY (h.x IS NOT NULL AND p.x = h.x) DESC,
                                       CASE WHEN h.x IS NULL THEN 0 ELSE p.s END DESC NULLS LAST,
                                       abs(p.p - b.c::numeric)))[1] AS print
          FROM p JOIN store.bar_1d_raw b ON b.instrument_id = p.instrument_id AND b.day = p.day
          LEFT JOIN home h ON h.instrument_id = p.instrument_id
         GROUP BY p.instrument_id, p.day
      )
      SELECT i.symbol, b.day::text AS day, ${member(sql`b.day`)} AS member,
             b.o::float8 AS o, b.h::float8 AS h, b.l::float8 AS l, b.c::float8 AS c,
             a.top::float8 AS top, a.bottom::float8 AS bottom, a.minutes, a.last::float8 AS last,
             q.print::float8 AS print, q.top::float8 AS "topPrint", q.bottom::float8 AS "bottomPrint"
        FROM a
        JOIN store.bar_1d_raw b ON b.instrument_id = a.instrument_id AND b.day = a.day
        JOIN store.instrument i ON i.instrument_id = a.instrument_id
        LEFT JOIN q ON q.instrument_id = a.instrument_id AND q.day = a.day
       WHERE b.day >= ${from} AND b.day < ${before} AND b.day <= ${input.to}
         AND b.v > 0 AND b.l > 0 AND b.c > 0 AND ${read}`;
    for (const r of rows)
      for (const f of falseOn(r))
        found.push({ symbol: r.symbol, day: r.day, member: r.member, ...f });
  };
  const months = monthsOf(input.from, input.to);
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, months.length) }, async () => {
      for (let m = months.shift(); m; m = months.shift()) await month(m);
    }),
  );

  // One payment listed more than once, and taken off as often.
  const paid = await sql<
    {
      symbol: string;
      day: string;
      member: boolean;
      again: number[];
      each: number[];
      step: number;
    }[]
  >`
    WITH listed AS (
      SELECT instrument_id, ex_date, cash_rate, count(*) AS times FROM store.corporate_action
       WHERE kind = 'cash_dividend' AND cash_rate > 0 AND instrument_id IS NOT NULL
         AND ex_date >= ${input.from} AND ex_date <= ${input.to} ${only}
       GROUP BY 1, 2, 3
    ), twice AS (
      SELECT instrument_id, ex_date, array_agg(cash_rate) AS each,
             array_agg(cash_rate) FILTER (WHERE times > 1) AS again
        FROM listed GROUP BY 1, 2 HAVING bool_or(times > 1)
    )
    SELECT i.symbol, t.ex_date::text AS day, ${member(sql`t.ex_date`)} AS member,
           f.dividend_factor::float8 AS step,
           ARRAY(SELECT (x / f.prev_close)::float8 FROM unnest(t.again) x) AS again,
           ARRAY(SELECT (x / f.prev_close)::float8 FROM unnest(t.each) x) AS each
      FROM twice t
      JOIN store.instrument i USING (instrument_id)
      JOIN store.factor_set s ON s.instrument_id = t.instrument_id AND s.is_current
      JOIN store.factor f ON f.instrument_id = t.instrument_id AND f.set_no = s.set_no
                         AND f.ex_date = t.ex_date
     WHERE f.prev_close > 0 AND ${read}`;
  for (const p of paid) {
    if (BOTH_PAID.has(`${p.symbol} ${p.day}`)) continue;
    const off = paidAgain(p);
    if (off !== null)
      found.push({ symbol: p.symbol, day: p.day, member: p.member, kind: 'dividend', off });
  }

  // A split, spin-off or merger that the adjusting made worse, or passed over.
  for (const j of await jumps(sql, input))
    if (j.kind !== 'plain')
      found.push({
        symbol: j.symbol,
        day: j.day,
        kind: 'jump',
        off: six(j.adjusted),
        member: j.groups.length > 0,
      });

  const key = (f: FalsePrice) => `${f.day} ${f.symbol} ${f.kind}`;
  return found.sort((a, b) => (key(a) < key(b) ? -1 : 1));
}

const KINDS: Record<FalsePrice['kind'], string> = {
  close: 'close, times the closing auction’s',
  high: 'high, times the highest minute',
  low: 'low, the lowest minute over it',
  dividend: 'dividend taken off more than once, as a part of the price',
  jump: 'jump from the adjusting, next open over the close',
};

export function falsePriceText(f: FalsePrice): string {
  return `${f.symbol} ${f.day}: ${KINDS[f.kind]}: ${f.off.toFixed(6)}${f.member ? ' (index member)' : ''}`;
}

/** The nightly figures as the app shows them: members first, then the largest. */
export function falsePricesReport(
  found: readonly FalsePrice[],
  days: { from: string; to: string },
): FalsePrices {
  const size = (f: FalsePrice) => (f.kind === 'dividend' ? f.off : Math.abs(f.off - 1));
  return {
    ...days,
    count: found.length,
    found: [...found]
      .sort((a, b) => Number(b.member) - Number(a.member) || size(b) - size(a))
      .slice(0, FALSE_PRICES_MAX),
    failed: null,
  };
}

export function falsePricesText(
  found: readonly FalsePrice[],
  days: { from: string; to: string },
): string[] {
  const of = (kind: FalsePrice['kind']) => found.filter((f) => f.kind === kind);
  return [
    `Prices that cannot be true, ${days.from} to ${days.to}: ${found.length}` +
      ` (${found.filter((f) => f.member).length} of index members).`,
    ...(Object.keys(KINDS) as FalsePrice['kind'][]).map((k) => `  ${k}: ${of(k).length}`),
    `Dividends corrected already: ${DOUBLED_DIVIDENDS.length}.`,
    ...found.filter((f) => f.member || found.length <= 40).map((f) => `  ${falsePriceText(f)}`),
  ];
}

export function falsePricesCsv(found: readonly FalsePrice[]): string {
  return [
    'symbol,day,kind,off,member',
    ...found.map((f) => [f.symbol, f.day, f.kind, f.off.toFixed(6), f.member].join(',')),
    '',
  ].join('\n');
}
