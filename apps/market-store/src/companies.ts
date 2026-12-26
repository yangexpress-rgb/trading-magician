import {
  addDays,
  MARKET_STORE_DIFFERENCES_MAX,
  nyDate,
  type MarketStorePriceCheck,
} from '@tm/domain';
import type { Adjustment, VendorBar } from './adjust';
import type { Sql } from './db';
import { nyDayStart } from './intraday';
import { ownerOn, tickerOwners, withFormers, type TickerOwners } from './owners';
import { overlap, priceRanges, type PriceDay, type Range } from './served';
import type { IntradayVendor, MarketDataVendor } from './vendor';

/**
 * Whether an index member's bars are that member's (N877): `compare --companies`. Alpaca joins a
 * company's days under all its tickers and answers a ticker with the company that has it today. A
 * ticker that changed hands in a merger so gives the other company's days (DD before 2017-09-01 is
 * Dow Chemical, not DuPont), and every check that asks by ticker agrees with itself. This one asks
 * for each membership stretch as of its last day, and compares with what the store holds. Where that
 * differs it asks again as of ten days before and of the first day: index lists are a few days off,
 * and a company may have taken a new form under the same ticker. A bar that one of them gives is right.
 *
 * It reads the store and writes nothing to it.
 */

/** One stay of a ticker in an index, cut to the days asked for. */
export interface MemberStretch {
  group: string;
  symbol: string;
  from: string;
  /** The last day as a member; Alpaca is asked who had the ticker on it, first of all. */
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

const samePrices = (b: HeldBar, x: VendorBar) => PRICES.every((f) => Number(b[f]) === x[f]);

/** One stretch's stored bars against Alpaca's answers, one per day it was asked as of (pure). */
export function compareStretch(
  held: readonly HeldBar[],
  answers: readonly (readonly VendorBar[])[],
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
  const theirs = new Map<string, VendorBar[]>();
  for (const b of answers.flat()) theirs.set(b.t, [...(theirs.get(b.t) ?? []), b]);
  const asked = theirs.size;
  const off: string[] = [];
  let same = 0;
  let price = 0;
  let volume = 0;
  let onlyHeld = 0;
  let worst = 0;
  for (const b of held) {
    const given = theirs.get(b.t);
    theirs.delete(b.t);
    const priced = given?.filter((x) => samePrices(b, x)) ?? [];
    if (priced.some((x) => x.v === Number(b.v))) {
      same += 1;
      continue;
    }
    off.push(b.day);
    if (!given) onlyHeld += 1;
    else if (priced.length) volume += 1;
    else {
      price += 1;
      worst = Math.max(worst, Math.min(...given.map((x) => Math.abs(Number(b.c) / x.c - 1))));
    }
  }
  for (const t of theirs.keys()) off.push(t.slice(0, 10));
  off.sort();
  return {
    held: held.length,
    asked,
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
/** How long before a stretch's end the second question lies. */
const EARLIER_DAYS = 10;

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
      const ask = async (on: string) => {
        const got = await vendor.dailyBars([s.symbol], s.from, s.to, 'raw', on);
        requests += got.requests;
        return (got.data.get(s.symbol) ?? []).filter((b) => b.t.slice(0, 10) <= s.to);
      };
      const holders = await holdersOf(sql, s);
      const held = await Promise.all(holders.map((h) => heldBars(sql, owners, h.instrumentId, s)));
      const compare = (answers: VendorBar[][]): StretchCheck[] =>
        holders.length
          ? holders.map((h, i) => ({ ...s, ...h, ...compareStretch(held[i] ?? [], answers) }))
          : [
              {
                ...s,
                instrumentId: null,
                heldAs: null,
                by: null,
                ...compareStretch([], answers),
              },
            ];
      const answers = [await ask(s.to)];
      let checks = compare(answers);
      const earlier = addDays(s.to, -EARLIER_DAYS);
      for (const on of new Set([earlier > s.from ? earlier : s.from, s.from])) {
        if (!checks.some(isOff)) break;
        answers.push(await ask(on));
        checks = compare(answers);
      }
      out[k] = checks;
      onStretch(s, answers[0] ?? [], checks);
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

/** Where the member lists' stays are checked from: Alpaca's first day. */
export const MEMBERS_FROM = '2016-01-04';

/**
 * Stays looked into on 2026-12-26 that raise no alert every night (N879), by the ticker in the list
 * and the last day as a member. A stay leaves this list when its bars are corrected.
 */
export const KNOWN_STAYS: readonly { symbol: string; to: string; why: string }[] = [
  ...[
    ['ANDV', '2018-09-30'],
    ['CBS', '2019-12-04'],
    ['CDAY', '2024-01-31'],
    ['COG', '2021-10-03'],
    ['DD', '2017-08-31'],
    ['LB', '2021-08-02'],
    ['PARA', '2025-08-07'],
    ['SATS', '2026-06-23'],
    ['SNDK', '2016-03-15'],
    ['SNDK', '2016-05-11'],
    ['STI', '2019-12-08'],
    ['TE', '2016-06-30'],
    ['VIAC', '2022-02-16'],
  ].map(([symbol = '', to = '']) => ({
    symbol,
    to,
    why: 'Found on 2026-12-26; its correction is prepared.',
  })),
  {
    symbol: 'BBT',
    to: '2019-12-08',
    why: 'Another company has the ticker today; back tests read BB&T under TFC and are right.',
  },
  {
    symbol: 'CCEP',
    to: '2016-05-30',
    why: 'The S&P 500 list has the company twice, as CCE and as CCEP; the ticker did not exist yet.',
  },
  {
    symbol: 'IR',
    to: '2020-03-02',
    why: 'Gardner Denver has the ticker since; back tests read Ingersoll-Rand under TT and are right.',
  },
  {
    symbol: 'KDP',
    to: '2018-07-01',
    why: 'The list gives Dr Pepper Snapple the ticker it got a week later; the bars are right.',
  },
];

/** Every member's stay, asked and compared, as the nightly check tells the app (N879). */
export async function membersCheck(
  sql: Sql,
  vendor: Pick<MarketDataVendor, 'dailyBars'>,
  input: { from: string; to: string; known?: typeof KNOWN_STAYS },
): Promise<{
  members: NonNullable<MarketStorePriceCheck['members']>;
  off: StretchCheck[];
  requests: number;
}> {
  const stretches = await memberStretches(sql, input.from, input.to);
  const { checks, requests } = await checkStretches(sql, vendor, stretches);
  // One line a stay, by the reader that is furthest off, whichever index it was in.
  const by = new Map<string, StretchCheck>();
  const days = (c: StretchCheck) => c.price + c.onlyHeld + c.onlyAsked;
  for (const c of checks.filter(isOff)) {
    const key = `${c.symbol}|${c.to}`;
    const seen = by.get(key);
    if (!seen || days(c) > days(seen)) by.set(key, c);
  }
  const known = new Map(
    (input.known ?? KNOWN_STAYS).map((k) => [`${k.symbol}|${k.to}` as string, k.why] as const),
  );
  const lines = [...by].map(([key, c]) => ({
    line: { symbol: c.symbol, from: c.from, to: c.to, days: days(c) },
    why: known.get(key),
    check: c,
  }));
  return {
    members: {
      stays: stretches.length,
      differing: lines
        .filter((l) => l.why === undefined)
        .map((l) => l.line)
        .slice(0, MARKET_STORE_DIFFERENCES_MAX),
      known: lines.flatMap((l) => (l.why === undefined ? [] : [{ ...l.line, why: l.why }])),
      failed: null,
    },
    off: lines.filter((l) => l.why === undefined).map((l) => l.check),
    requests,
  };
}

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

/** One stay that differs, in a line. */
export const stayText = (c: StretchCheck): string =>
  `${c.symbol} ${c.group} ${c.from} to ${c.to}, held as ${c.heldAs ?? 'nothing'}` +
  `${c.by ? ` (by ${c.by})` : ''}: ${c.price} days with other prices (closes up to ` +
  `${(c.worst * 100).toFixed(2)}% off), ${c.onlyHeld} only in the store, ` +
  `${c.onlyAsked} only at Alpaca, ${c.same} the same; ${c.firstOff} to ${c.lastOff}`;

/** What was found, in lines: the stretches that differ, then the companies held twice. */
export function stretchText(checks: readonly StretchCheck[], twins: readonly Twins[]): string[] {
  const off = checks.filter(isOff);
  const stays = new Set(checks.map((c) => `${c.group}|${c.symbol}|${c.from}`)).size;
  const volumes = checks.filter((c) => !isOff(c) && c.volume > 0);
  return [
    `${stays} membership stretches, ${checks.length} comparisons: ${off.length} differ in prices or days, ` +
      `${volumes.length} in volumes alone.`,
    ...off.map((c) => `  ${stayText(c)}`),
    `${twins.length} pairs of members hold the same bars:`,
    ...twins.map((t) => `  ${t.a} and ${t.b}: ${t.days} days, ${t.first} to ${t.last}`),
  ];
}

/** A former member whose own bars Alpaca gives only for its ticker as of a day. */
export interface FormerMember {
  /** The ticker in the member list. */
  ticker: string;
  /** The last trading day under it, also the day Alpaca is asked as of. */
  last: string;
  name: string;
}

/**
 * The stays the sweep of 2026-12-26 found to hold another company's bars, or none. For a company
 * that changed its ticker while a member (CBS, VIAC, PARA) each ticker has an entry of its own.
 */
export const FORMER_MEMBERS: readonly FormerMember[] = [
  { ticker: 'ANDV', last: '2018-09-28', name: 'Andeavor, before August 2017 Tesoro' },
  { ticker: 'CBS', last: '2019-12-04', name: 'CBS Corporation' },
  { ticker: 'CDAY', last: '2024-01-31', name: 'Ceridian HCM, now Dayforce' },
  { ticker: 'COG', last: '2021-10-01', name: 'Cabot Oil & Gas, now Coterra Energy' },
  { ticker: 'DD', last: '2017-08-31', name: 'E. I. du Pont de Nemours' },
  { ticker: 'LB', last: '2021-08-02', name: 'L Brands, now Bath & Body Works' },
  { ticker: 'PARA', last: '2025-08-06', name: 'Paramount Global' },
  { ticker: 'SATS', last: '2026-06-23', name: 'EchoStar' },
  { ticker: 'SNDK', last: '2016-05-11', name: 'SanDisk, bought by Western Digital in 2016' },
  { ticker: 'STI', last: '2019-12-06', name: 'SunTrust Banks' },
  { ticker: 'TE', last: '2016-06-30', name: 'TECO Energy' },
  { ticker: 'VIAC', last: '2022-02-16', name: 'ViacomCBS' },
];

const NY_TIME = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
/** Minutes after midnight in New York. */
const nyMinute = (t: string): number => {
  const [h, m] = NY_TIME.format(new Date(t)).split(':');
  return Number(h) * 60 + Number(m);
};

/** Days running that must leave a constant before it counts as moved: one bad bar is no event. */
const MOVED_DAYS = 3;

/** Where an adjusted series' constant moves: prices before `day` are multiplied by `ratio`. */
export interface OwnMove {
  day: string;
  ratio: number;
}

/**
 * A former member's own adjustment, by day (pure). Asked for a ticker as of a day, Alpaca gives that
 * company's raw bars, but adjusts them for what the ticker's later owner did too: Paramount's come
 * back a thousand times too high. Those later events multiply every day alike, so they go when the
 * last day is set to 1; what then moves the constant are the company's own splits and dividends.
 */
export function ownAdjustment(days: readonly PriceDay[]): {
  factors: Map<string, number>;
  moves: OwnMove[];
} {
  const ranges = days.map((d) => overlap(priceRanges(d), 0));
  const meets = (a: Range | null | undefined, b: Range) => !!a && a.lo <= b.hi && a.hi >= b.lo;
  const stretches: { from: number; at: Range }[] = [];
  let now: Range | null = null;
  for (let k = days.length - 1; k >= 0; k--) {
    const r = ranges[k];
    if (!r) continue;
    if (now && meets(r, now)) now = { lo: Math.max(now.lo, r.lo), hi: Math.min(now.hi, r.hi) };
    else {
      const next = ranges.slice(Math.max(0, k - MOVED_DAYS + 1), k + 1);
      const held: Range | null = now;
      if (held && next.some((x) => meets(x, held))) continue;
      now = { lo: r.lo, hi: r.hi };
      stretches.push({ from: k, at: now });
    }
    (stretches.at(-1) as { at: Range }).at = now;
  }
  const middle = (r: Range) => (r.lo + r.hi) / 2;
  const last = stretches[0] ? middle(stretches[0].at) : 1;
  const factors = new Map<string, number>();
  const moves: OwnMove[] = [];
  stretches.forEach((s, i) => {
    const factor = middle(s.at) / last;
    const before = stretches[i - 1];
    if (before)
      moves.push({
        day: (days[s.from + 1] as PriceDay).day,
        ratio: middle(s.at) / middle(before.at),
      });
    const until = stretches[i + 1]?.from ?? -1;
    for (let k = s.from; k > until; k--) factors.set((days[k] as PriceDay).day, factor);
  });
  return { factors, moves: moves.reverse() };
}

/**
 * The bars of `members` from `from` to each one's last day, for a trial on a copy: daily bars raw,
 * split-adjusted and fully adjusted to its last day, and 1-minute raw bars. Lines go out in order;
 * nothing is stored.
 */
export async function memberBars(
  vendor: Pick<MarketDataVendor, 'dailyBars'> & Pick<IntradayVendor, 'intradayBars'>,
  members: readonly FormerMember[],
  from: string,
  write: { daily: (lines: string[]) => void; minutes: (lines: string[]) => void },
): Promise<{ requests: number; moves: (OwnMove & { ticker: string; adjustment: string })[] }> {
  let requests = 0;
  const moves: (OwnMove & { ticker: string; adjustment: string })[] = [];
  const jobs: { minutes: boolean; run: () => Promise<string[]> }[] = [];
  for (const m of members) {
    jobs.push({
      minutes: false,
      run: async () => {
        const ask = async (adjustment: Adjustment) => {
          const got = await vendor.dailyBars([m.ticker], from, m.last, adjustment, m.last);
          requests += got.requests;
          return (got.data.get(m.ticker) ?? []).filter((b) => b.t.slice(0, 10) <= m.last);
        };
        const [raw, split, all] = await Promise.all([ask('raw'), ask('split'), ask('all')]);
        const line = (adjustment: Adjustment, b: VendorBar, price: number, volume: number) =>
          [
            m.ticker,
            b.t.slice(0, 10),
            adjustment,
            ...PRICES.map((f) => Number((b[f] * price).toFixed(6))),
            Math.trunc(b.v / volume),
          ].join(',');
        const own = (adjustment: 'split' | 'all', served: readonly VendorBar[]) => {
          const at = new Map(served.map((b) => [b.t, b]));
          const found = ownAdjustment(
            raw.flatMap((b) => {
              const s = at.get(b.t);
              if (!s) return [];
              const four = (x: VendorBar) => PRICES.map((f) => x[f]);
              return [{ day: b.t.slice(0, 10), raw: four(b), served: four(s) }];
            }),
          );
          for (const x of found.moves) moves.push({ ticker: m.ticker, adjustment, ...x });
          return found.factors;
        };
        const splits = own('split', split);
        const alls = own('all', all);
        const factor = (by: ReadonlyMap<string, number>, b: VendorBar) =>
          by.get(b.t.slice(0, 10)) ?? 1;
        return [
          ...raw.map((b) => line('raw', b, 1, 1)),
          ...raw.map((b) => line('split', b, factor(splits, b), factor(splits, b))),
          ...raw.map((b) => line('all', b, factor(alls, b), factor(splits, b))),
        ];
      },
    });
    // A quarter a request series, so that the requests of one stock run side by side.
    for (let start = from; start <= m.last;) {
      const next = addDays(start, 91);
      const first = start;
      const end = next <= m.last ? next : addDays(m.last, 1);
      jobs.push({
        minutes: true,
        run: async () => {
          const lines: string[] = [];
          const to = new Date(Date.parse(nyDayStart(end)) - 1_000).toISOString();
          const got = await vendor.intradayBars(
            [m.ticker],
            '1Min',
            nyDayStart(first),
            to,
            async (page) => {
              for (const b of page.get(m.ticker) ?? [])
                lines.push([m.ticker, nyDate(b.t), nyMinute(b.t), b.c, b.v].join(','));
            },
            'raw',
            m.last,
          );
          requests += got.requests;
          return lines;
        },
      });
      start = end;
    }
  }
  const done: (string[] | undefined)[] = [];
  let next = 0;
  let written = 0;
  const work = async () => {
    for (let k = next++; k < jobs.length; k = next++) {
      done[k] = await (jobs[k] as (typeof jobs)[number]).run();
      for (let lines = done[written]; lines; lines = done[written]) {
        (jobs[written]?.minutes ? write.minutes : write.daily)(lines);
        done[written] = [];
        written += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  return { requests, moves };
}
