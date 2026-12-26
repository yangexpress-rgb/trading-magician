import { addDays } from '@tm/domain';
import type { VendorBar } from './adjust';
import type { Sql } from './db';
import { ownerOn, tickerOwners, withFormers, type TickerOwners } from './owners';
import type { MarketDataVendor } from './vendor';

/**
 * Whether an index member's bars are that member's (N877): `compare --companies`. Alpaca joins a
 * company's days under all its tickers and answers a ticker with the company that has it today. A
 * ticker that changed hands in a merger so gives the other company's days (DD before 2017-09-01 is
 * Dow Chemical, not DuPont), and every check that asks by ticker agrees with itself. This one asks
 * for each membership stretch as of a day inside it, and compares with what the store holds.
 *
 * It reads the store and writes nothing to it.
 */

/** One stay of a ticker in an index, cut to the days asked for. */
export interface MemberStretch {
  group: string;
  symbol: string;
  from: string;
  /** The last day as a member; Alpaca is asked who had the ticker on it. */
  to: string;
  /** The app's instrument for the member; null when the app has none for that company. */
  appInstrumentId: string | null;
}

/** What one instrument of the store holds for a stretch, against the company Alpaca names. */
export interface StretchCheck extends MemberStretch {
  /** The instrument whose bars were compared; null when the store has none for the member. */
  instrumentId: number | null;
  heldAs: string | null;
  /** How a reader comes to it: by the app's instrument, by the ticker, or both ways. */
  by: 'instrument' | 'ticker' | 'both' | null;
  held: number;
  asked: number;
  same: number;
  /** Days on both sides with another price, and with another volume alone. */
  price: number;
  volume: number;
  onlyHeld: number;
  onlyAsked: number;
  firstOff: string | null;
  lastOff: string | null;
  /** The largest difference of a close, as a part of Alpaca's. */
  worst: number;
}

/** Two instruments with the same bars, day by day: one company held twice. */
export interface Twins {
  a: string;
  aId: number;
  b: string;
  bId: number;
  days: number;
  first: string;
  last: string;
}

/** The members' stretches from `from` to `through`, one per ticker, index and stay. */
export async function memberStretches(
  sql: Sql,
  from: string,
  through: string,
  symbols?: readonly string[],
): Promise<MemberStretch[]> {
  const rows = await sql<
    { group: string; symbol: string; id: string | null; from: string; to: string | null }[]
  >`
    SELECT group_id AS "group", symbol, app_instrument_id AS id, from_date::text AS "from",
           to_date::text AS "to"
      FROM store.membership_period
     WHERE group_id IN ('sp500', 'ndx') AND from_date <= ${through}
       AND (to_date IS NULL OR to_date > ${from})
       ${symbols?.length ? sql`AND symbol IN ${sql(symbols as string[])}` : sql``}
     ORDER BY symbol, group_id, from_date`;
  return rows.map((r) => {
    const last = r.to === null ? through : addDays(r.to, -1);
    return {
      group: r.group,
      symbol: r.symbol,
      from: r.from > from ? r.from : from,
      to: last < through ? last : through,
      appInstrumentId: r.id,
    };
  });
}

interface HeldBar {
  day: string;
  t: string;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string;
}

const PRICES = ['o', 'h', 'l', 'c'] as const;

/** One stretch's stored bars against Alpaca's of the company that had the ticker (pure). */
export function compareStretch(
  held: readonly HeldBar[],
  asked: readonly VendorBar[],
): Pick<
  StretchCheck,
  | 'held'
  | 'asked'
  | 'same'
  | 'price'
  | 'volume'
  | 'onlyHeld'
  | 'onlyAsked'
  | 'firstOff'
  | 'lastOff'
  | 'worst'
> {
  const theirs = new Map(asked.map((b) => [b.t, b]));
  const off: string[] = [];
  let same = 0;
  let price = 0;
  let volume = 0;
  let onlyHeld = 0;
  let worst = 0;
  for (const b of held) {
    const other = theirs.get(b.t);
    theirs.delete(b.t);
    if (!other) onlyHeld += 1;
    else if (PRICES.some((f) => Number(b[f]) !== other[f])) {
      price += 1;
      worst = Math.max(worst, Math.abs(Number(b.c) / other.c - 1));
    } else if (Number(b.v) !== other.v) volume += 1;
    else {
      same += 1;
      continue;
    }
    off.push(b.day);
  }
  for (const t of theirs.keys()) off.push(t.slice(0, 10));
  off.sort();
  return {
    held: held.length,
    asked: asked.length,
    same,
    price,
    volume,
    onlyHeld,
    onlyAsked: theirs.size,
    firstOff: off[0] ?? null,
    lastOff: off.at(-1) ?? null,
    worst,
  };
}

/** Requests under way at a time; the store's allowance paces them. */
const AT_ONCE = 8;

/** Every stretch, asked as of its last day and compared with what each reader would get. */
export async function checkStretches(
  sql: Sql,
  vendor: Pick<MarketDataVendor, 'dailyBars'>,
  stretches: readonly MemberStretch[],
  onStretch: (s: MemberStretch, bars: readonly VendorBar[], checks: StretchCheck[]) => void = () =>
    undefined,
): Promise<{ checks: StretchCheck[]; requests: number }> {
  const owners = await tickerOwners(sql);
  const out: StretchCheck[][] = [];
  let requests = 0;
  let next = 0;
  const work = async () => {
    for (let k = next++; k < stretches.length; k = next++) {
      const s = stretches[k] as MemberStretch;
      const got = await vendor.dailyBars([s.symbol], s.from, s.to, 'raw', s.to);
      requests += got.requests;
      const bars = (got.data.get(s.symbol) ?? []).filter((b) => b.t.slice(0, 10) <= s.to);
      const checks: StretchCheck[] = [];
      for (const h of await holdersOf(sql, s))
        checks.push({
          ...s,
          ...h,
          ...compareStretch(await heldBars(sql, owners, h.instrumentId, s), bars),
        });
      if (!checks.length)
        checks.push({
          ...s,
          instrumentId: null,
          heldAs: null,
          by: null,
          ...compareStretch([], bars),
        });
      out[k] = checks;
      onStretch(s, bars, checks);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  return { checks: out.flat(), requests };
}

/** The instruments a reader takes for a member: the app's own, and today's holder of the ticker. */
async function holdersOf(
  sql: Sql,
  s: MemberStretch,
): Promise<{ instrumentId: number; heldAs: string; by: 'instrument' | 'ticker' | 'both' }[]> {
  const rows = await sql<{ id: string; symbol: string; app: string | null }[]>`
    SELECT instrument_id AS id, symbol, app_instrument_id AS app FROM store.instrument
     WHERE ticker_of IS NULL
       AND (symbol = ${s.symbol} OR app_instrument_id = ${s.appInstrumentId})
     ORDER BY instrument_id`;
  return rows.map((r) => {
    const own = s.appInstrumentId !== null && r.app === s.appInstrumentId;
    return {
      instrumentId: Number(r.id),
      heldAs: r.symbol,
      by: own ? (r.symbol === s.symbol ? 'both' : 'instrument') : 'ticker',
    };
  });
}

/** The raw bars a holder's readers get for these days, its ticker's former owners' among them. */
async function heldBars(
  sql: Sql,
  owners: TickerOwners,
  holder: number,
  s: MemberStretch,
): Promise<HeldBar[]> {
  const rows = await sql<(HeldBar & { id: string })[]>`
    SELECT instrument_id AS id, day::text AS day, t, o::text AS o, h::text AS h, l::text AS l,
           c::text AS c, v::text AS v
      FROM store.bar_1d_raw
     WHERE instrument_id IN ${sql(withFormers(owners, [holder]))}
       AND day BETWEEN ${s.from} AND ${s.to}
     ORDER BY day`;
  return rows.filter((r) => ownerOn(owners, holder, r.day) === Number(r.id));
}

/** Pairs of members' instruments that hold equal bars (prices and volume) on 5 days or more. */
export async function findTwins(sql: Sql, from: string): Promise<Twins[]> {
  const rows = await sql<
    { a: string; aid: string; b: string; bid: string; days: number; first: string; last: string }[]
  >`
    WITH member AS (
      SELECT i.instrument_id, i.symbol FROM store.instrument i
       WHERE EXISTS (SELECT 1 FROM store.membership_period p
                      WHERE p.group_id IN ('sp500', 'ndx') AND (p.to_date IS NULL OR p.to_date > ${from})
                        AND (p.symbol = i.symbol OR p.app_instrument_id = i.app_instrument_id))
    ), bar AS MATERIALIZED (
      SELECT b.instrument_id, m.symbol, b.day, b.o, b.h, b.l, b.c, b.v
        FROM store.bar_1d_raw b JOIN member m USING (instrument_id)
       WHERE b.day >= ${from} AND b.v > 0
    )
    SELECT x.symbol AS a, x.instrument_id AS aid, y.symbol AS b, y.instrument_id AS bid,
           count(*)::int AS days, min(x.day)::text AS first, max(x.day)::text AS last
      FROM bar x JOIN bar y
        ON y.day = x.day AND y.o = x.o AND y.h = x.h AND y.l = x.l AND y.c = x.c AND y.v = x.v
       AND y.instrument_id > x.instrument_id
     GROUP BY 1, 2, 3, 4 HAVING count(*) >= 5
     ORDER BY 1, 3`;
  return rows.map((r) => ({
    a: r.a,
    aId: Number(r.aid),
    b: r.b,
    bId: Number(r.bid),
    days: r.days,
    first: r.first,
    last: r.last,
  }));
}

/** A stretch whose prices or days are not those of the company Alpaca names. */
export const isOff = (c: StretchCheck): boolean => c.price + c.onlyHeld + c.onlyAsked > 0;

const HEADING =
  'index,ticker,from,to,held_as,instrument_id,by,days_held,days_asked,same,price_differs,' +
  'volume_differs,only_held,only_asked,first_off,last_off,worst_close';

/** Every stretch as CSV lines, a heading first. */
export function stretchCsv(checks: readonly StretchCheck[]): string {
  const lines = checks.map((c) =>
    [
      c.group,
      c.symbol,
      c.from,
      c.to,
      c.heldAs ?? '',
      c.instrumentId ?? '',
      c.by ?? '',
      c.held,
      c.asked,
      c.same,
      c.price,
      c.volume,
      c.onlyHeld,
      c.onlyAsked,
      c.firstOff ?? '',
      c.lastOff ?? '',
      c.worst.toFixed(6),
    ].join(','),
  );
  return `${[HEADING, ...lines].join('\n')}\n`;
}

/** What was found, in lines: the stretches that differ, then the companies held twice. */
export function stretchText(checks: readonly StretchCheck[], twins: readonly Twins[]): string[] {
  const off = checks.filter(isOff);
  const stays = new Set(checks.map((c) => `${c.group}|${c.symbol}|${c.from}`)).size;
  const volumes = checks.filter((c) => !isOff(c) && c.volume > 0);
  return [
    `${stays} membership stretches, ${checks.length} comparisons: ${off.length} differ in prices or days, ` +
      `${volumes.length} in volumes alone.`,
    ...off.map(
      (c) =>
        `  ${c.symbol} ${c.group} ${c.from} to ${c.to}, held as ${c.heldAs ?? 'nothing'}` +
        `${c.by ? ` (by ${c.by})` : ''}: ${c.price} days with other prices (closes up to ` +
        `${(c.worst * 100).toFixed(2)}% off), ${c.onlyHeld} only in the store, ` +
        `${c.onlyAsked} only at Alpaca, ${c.same} the same; ${c.firstOff} to ${c.lastOff}`,
    ),
    `${twins.length} pairs of members hold the same bars:`,
    ...twins.map((t) => `  ${t.a} and ${t.b}: ${t.days} days, ${t.first} to ${t.last}`),
  ];
}
