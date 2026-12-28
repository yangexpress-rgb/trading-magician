import { correctedDay } from '@tm/alpaca';
import {
  addDays,
  currentSymbolFor,
  MARKET_STORE_DIFFERENCES_MAX,
  type MarketStorePriceCheck,
  NDX_PERIODS,
  oneSideWithin,
  type PriceSegment,
  priceSourceOf,
  samePrice,
  sameVolume,
  SP500_PERIODS,
  TOLERANCES,
  tradingDays,
} from '@tm/domain';
import type { VendorBar } from './adjust';
import type { Sql } from './db';
import { ownerOn, tickerOwners, withFormers } from './owners';
import type { MarketDataVendor } from './vendor';

/**
 * Whether the index lists can be priced completely (N880): `compare --index-days`. For every index and
 * every member-day it answers three questions, whatever list of known faults exists:
 *
 * 1. Is there a bar of the right company, or does Alpaca itself have none?
 * 2. Are a stay's stored bars those Alpaca gives for the ticker as of a day inside the stay?
 * 3. Is any company in an index twice on one day?
 *
 * Alpaca is asked as of the first and as of the last day of each stay. Where the two name different
 * companies on one day, that day is open too: the list may keep a ticker some days longer than the
 * company did. It reads the store and writes nothing to it. The nightly update runs it too.
 */

/** Where the member lists are checked from: Alpaca's first day. */
export const MEMBERS_FROM = '2016-01-04';

/** One stay of a member, with the instrument a back test reads for it. */
export interface Stay {
  group: string;
  symbol: string;
  from: string;
  to: string;
  /** Null when no instrument stands for the member. */
  instrumentId: number | null;
  heldAs: string | null;
}

/** Consecutive member-days of one stay with the same finding. */
export interface DayRange {
  group: string;
  symbol: string;
  heldAs: string | null;
  finding:
    /** Alpaca has the company's bar, the store does not. */
    | 'missing'
    /** Neither has one. */
    | 'vendor has none'
    /** The store's prices are not those of the company. */
    | 'other prices'
    /** The store has a bar on a day Alpaca gives none for the company. */
    | 'only in the store'
    /** As of the stay's first and last day Alpaca names two companies. */
    | 'two companies'
    /** Same prices, another volume. */
    | 'volume'
    /** The same company is in the index under another ticker that day. */
    | 'twice';
  from: string;
  to: string;
  days: number;
  /** The other ticker, or the two closes of the first day. */
  detail: string;
  /** Why it is as it should be; null while the case is open. */
  why: string | null;
}

export interface IndexDays {
  from: string;
  to: string;
  groups: { group: string; stays: number; memberDays: number; fewest: number; most: number }[];
  stays: Stay[];
  /** Member-days whose bar is the company's. */
  right: number;
  ranges: DayRange[];
}

/** Days looked into by hand whose finding is as it should be. */
export interface ExplainedDays {
  symbol: string;
  from: string;
  to: string;
  finding: DayRange['finding'];
  why: string;
}

/**
 * Members the list keeps for some days after they last traded: the index committee's change comes
 * later than the takeover. `from` is the first day without trading, `to` the last day on the list.
 */
const STOPPED: readonly [symbol: string, from: string, to: string, cause: string][] = [
  ['AGN', '2020-05-11', '2020-05-11', 'Taken over by AbbVie'],
  ['ANSS', '2025-07-17', '2025-07-25', 'Taken over by Synopsys'],
  ['ATVI', '2023-10-16', '2023-10-17', 'Taken over by Microsoft'],
  ['AVB', '2026-08-17', '2026-08-17', 'Merged with Equity Residential into Vivmark Residential'],
  ['CTLT', '2024-12-18', '2024-12-20', 'Taken over by Novo Holdings'],
  ['CTXS', '2022-09-30', '2022-09-30', 'Taken over by Vista and Elliott'],
  ['CXO', '2021-01-19', '2021-01-20', 'Taken over by ConocoPhillips'],
  ['DAY', '2026-02-04', '2026-02-06', 'Taken over by Thoma Bravo'],
  ['ESRX', '2018-12-21', '2018-12-21', 'Taken over by Cigna'],
  ['ETFC', '2020-10-02', '2020-10-06', 'Taken over by Morgan Stanley'],
  ['FRC', '2023-05-01', '2023-05-03', 'Halted: closed by its regulator before the open'],
  ['HES', '2025-07-18', '2025-07-22', 'Taken over by Chevron'],
  ['HOLX', '2026-04-07', '2026-04-08', 'Taken over by Blackstone and TPG'],
  ['JNPR', '2025-07-02', '2025-07-08', 'Taken over by Hewlett Packard Enterprise'],
  ['KVUE', '2026-11-02', '2026-11-03', 'Taken over by Kimberly-Clark'],
  ['MRO', '2024-11-22', '2024-11-25', 'Taken over by ConocoPhillips'],
  ['MXIM', '2021-08-26', '2021-08-27', 'Taken over by Analog Devices'],
  ['NBL', '2020-10-05', '2020-10-09', 'Taken over by Chevron'],
  ['NFX', '2019-02-14', '2019-02-14', 'Taken over by Encana'],
  [
    'PARA',
    '2025-08-07',
    '2025-08-07',
    'Merged into Paramount Skydance, on the list as PSKY a day later',
  ],
  ['PXD', '2024-05-03', '2024-05-07', 'Taken over by Exxon Mobil'],
  ['RHT', '2019-07-09', '2019-07-12', 'Taken over by IBM'],
  ['RTN', '2020-04-03', '2020-04-03', 'Merged with United Technologies'],
  ['SIVB', '2023-03-10', '2023-03-14', 'Halted: closed by its regulator that morning'],
  ['TECH', '2026-12-03', '2026-12-03', 'Taken over by Merck KGaA'],
  ['TSS', '2019-09-18', '2019-09-20', 'Taken over by Global Payments'],
  ['TWTR', '2022-10-28', '2022-10-31', 'Taken over by Elon Musk'],
  ['VAR', '2021-04-15', '2021-04-19', 'Taken over by Siemens Healthineers'],
  ['WBD', '2026-10-06', '2026-10-08', 'Taken over by Paramount Skydance'],
  ['WCG', '2020-01-24', '2020-01-27', 'Taken over by Centene'],
  ['XLNX', '2022-02-14', '2022-02-18', 'Taken over by AMD'],
];

export const EXPLAINED_DAYS: readonly ExplainedDays[] = [
  ...STOPPED.map(([symbol, from, to, cause]) => ({
    symbol,
    from,
    to,
    finding: 'vendor has none' as const,
    why: `${cause}; no trading from ${from}, the list keeps it to ${to}`,
  })),
  {
    symbol: 'AMCR',
    from: '2019-06-07',
    to: '2019-06-10',
    finding: 'vendor has none',
    why: 'Not yet listed: Amcor first traded on 2019-06-11, the list has it for Bemis from 2019-06-07',
  },
];

/**
 * Stays whose ticker in the list is not the one the company traded under then, or not on every day.
 * Alpaca is asked for these days by the ticker of the time.
 */
const TICKERS_THEN: readonly { symbol: string; from: string; segments: PriceSegment[] }[] = [
  // Yahoo and Wyndham Worldwide got the list's tickers only on leaving the index.
  { symbol: 'AABA', from: '2016-01-04', segments: [{ ticker: 'YHOO' }] },
  { symbol: 'WYND', from: '2016-01-04', segments: [{ ticker: 'WYN' }] },
  // Dr Pepper Snapple became Keurig Dr Pepper on 2018-07-10.
  { symbol: 'KDP', from: '2016-01-04', segments: [{ ticker: 'DPS' }] },
  {
    symbol: 'BHGE',
    from: '2016-01-04',
    segments: [{ ticker: 'BHI', asOf: '2017-07-03', until: '2017-07-05' }, { ticker: 'BHGE' }],
  },
  // ACE took over Chubb Corporation, its name and its ticker.
  {
    symbol: 'CB',
    from: '2016-01-04',
    segments: [{ ticker: 'ACE', asOf: '2016-01-14', until: '2016-01-15' }, { ticker: 'CB' }],
  },
  // IR was Gardner Denver's from 2020-03-02, a day before the list changes.
  { symbol: 'IR', from: '2016-01-04', segments: [{ ticker: 'IR', asOf: '2020-02-28' }] },
];

interface Bar {
  day: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}
const FIELDS = ['o', 'h', 'l', 'c'] as const;
/** N884: prices the same within T1's tolerance (the larger of $0.01 and 0.1%). */
const samePrices = (a: Bar, b: Bar) => FIELDS.every((f) => samePrice(a[f], b[f]));

/**
 * One stay's days (pure). `answers` are Alpaca's bars as of each day it was asked, the most telling
 * one first; a day is right when the stored bar is the one they all give.
 */
export function stayDays(
  days: readonly string[],
  held: ReadonlyMap<string, Bar>,
  answers: readonly ReadonlyMap<string, Bar>[],
): { day: string; finding: DayRange['finding'] | 'right'; detail: string }[] {
  return days.map((day) => {
    const own = held.get(day);
    const given = answers.flatMap((a) => a.get(day) ?? []);
    const first = given[0];
    if (!own && !first) return { day, finding: 'vendor has none', detail: '' };
    if (!own) return { day, finding: 'missing', detail: `Alpaca closes at ${first?.c}` };
    if (!first) return { day, finding: 'only in the store', detail: `stored close ${own.c}` };
    const other = given.find((g) => !samePrices(g, first));
    if (other)
      return {
        day,
        finding: 'two companies',
        detail: `Alpaca closes at ${first.c} and ${other.c}, stored ${own.c}`,
      };
    if (!samePrices(own, first))
      return { day, finding: 'other prices', detail: `stored close ${own.c}, Alpaca's ${first.c}` };
    if (!given.some((g) => sameVolume(g.v, own.v)))
      return { day, finding: 'volume', detail: `stored ${own.v}, Alpaca's ${first.v}` };
    return { day, finding: 'right', detail: '' };
  });
}

/** Findings of consecutive trading days as ranges (pure). */
export function rangesOf(
  stay: Pick<Stay, 'group' | 'symbol' | 'heldAs'>,
  found: readonly { day: string; finding: DayRange['finding'] | 'right'; detail: string }[],
): DayRange[] {
  const out: DayRange[] = [];
  let open: DayRange | null = null;
  for (const f of found) {
    if (open && open.finding === f.finding) {
      open.to = f.day;
      open.days += 1;
      continue;
    }
    open = null;
    if (f.finding === 'right') continue;
    open = {
      group: stay.group,
      symbol: stay.symbol,
      heldAs: stay.heldAs,
      finding: f.finding,
      from: f.day,
      to: f.day,
      days: 1,
      detail: f.detail,
      why: null,
    };
    out.push(open);
  }
  return out;
}

/** Members of one index that are one company on a day: one instrument, or two with the same bar (pure). */
export function twiceOn(
  members: readonly { symbol: string; instrumentId: number | null; bar: Bar | undefined }[],
): [string, string][] {
  const seen = new Map<string, string>();
  const out: [string, string][] = [];
  for (const m of members) {
    if (m.instrumentId === null) continue;
    const keys = [`id ${m.instrumentId}`];
    if (m.bar && m.bar.v > 0)
      keys.push(`bar ${m.bar.o} ${m.bar.h} ${m.bar.l} ${m.bar.c} ${m.bar.v}`);
    const other = keys.map((k) => seen.get(k)).find((s) => s !== undefined);
    if (other !== undefined) out.push([other, m.symbol]);
    for (const k of keys) if (!seen.has(k)) seen.set(k, m.symbol);
  }
  return out;
}

/** Every stay from `from` to `to`, with its instrument by the app's list or by this code's. */
export async function indexStays(
  sql: Sql,
  from: string,
  to: string,
  by: 'app' | 'code',
): Promise<Stay[]> {
  const rows = await sql<{ id: string; app: string | null; symbol: string }[]>`
    SELECT instrument_id AS id, app_instrument_id AS app, symbol FROM store.instrument
     WHERE ticker_of IS NULL ORDER BY app_instrument_id NULLS LAST, instrument_id DESC`;
  const byApp = new Map(rows.flatMap((r) => (r.app ? [[r.app, r] as const] : [])));
  const bySymbol = new Map([...rows].reverse().map((r) => [r.symbol, r]));
  const periods =
    by === 'code'
      ? [
          ...SP500_PERIODS.map((p) => ({ ...p, group: 'sp500' })),
          ...NDX_PERIODS.map((p) => ({ ...p, group: 'ndx' })),
        ].map((p) => ({ ...p, held: bySymbol.get(currentSymbolFor(p)) }))
      : (
          await sql<
            { group: string; symbol: string; id: string | null; from: string; to: string | null }[]
          >`SELECT group_id AS "group", symbol, app_instrument_id AS id, from_date::text AS "from",
                   to_date::text AS "to"
              FROM store.membership_period WHERE group_id IN ('sp500', 'ndx')`
        ).map((p) => ({ ...p, held: p.id ? byApp.get(p.id) : undefined }));
  return periods
    .filter((p) => p.from <= to && (p.to === null || p.to > from))
    .map((p) => {
      const last = p.to === null ? to : addDays(p.to, -1);
      return {
        group: p.group,
        symbol: p.symbol,
        from: p.from > from ? p.from : from,
        to: last < to ? last : to,
        instrumentId: p.held ? Number(p.held.id) : null,
        heldAs: p.held?.symbol ?? null,
      };
    })
    .filter((s) => s.from <= s.to)
    .sort((a, b) =>
      `${a.symbol}|${a.from}|${a.group}` < `${b.symbol}|${b.from}|${b.group}` ? -1 : 1,
    );
}

const AT_ONCE = 8;

/** The three counts over every member-day. */
export async function indexDays(
  sql: Sql,
  vendor: Pick<MarketDataVendor, 'dailyBars'>,
  input: { from: string; to: string; by: 'app' | 'code'; explained?: readonly ExplainedDays[] },
): Promise<IndexDays & { requests: number }> {
  const stays = await indexStays(sql, input.from, input.to, input.by);
  const owners = await tickerOwners(sql);
  const held = new Map<number, Promise<Map<string, Bar>>>();
  const barsOf = (id: number) => {
    const known = held.get(id);
    if (known) return known;
    const got = sql<(Bar & { id: string })[]>`
      SELECT instrument_id AS id, day::text AS day, o::float8 AS o, h::float8 AS h, l::float8 AS l,
             c::float8 AS c, v::float8 AS v
        FROM store.bar_1d_raw
       WHERE instrument_id IN ${sql(withFormers(owners, [id]))}
         AND day BETWEEN ${input.from} AND ${input.to}`.then(
      (rows) =>
        new Map(
          rows.filter((r) => ownerOn(owners, id, r.day) === Number(r.id)).map((r) => [r.day, r]),
        ),
    );
    held.set(id, got);
    return got;
  };
  let requests = 0;
  const cache = new Map<string, Promise<Map<string, Bar>>>();
  const ask = (ticker: string, from: string, to: string, on: string | undefined) => {
    const key = `${ticker}|${from}|${to}|${on ?? ''}`;
    const known = cache.get(key);
    if (known) return known;
    const got = vendor.dailyBars([ticker], from, to, 'raw', on).then((r) => {
      requests += r.requests;
      const bars = (r.data.get(ticker) ?? []) as readonly VendorBar[];
      return new Map(
        bars.map((b) => {
          const day = b.t.slice(0, 10);
          return [day, { day, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }];
        }),
      );
    });
    cache.set(key, got);
    return got;
  };
  /** Alpaca's bars of the member's company, one map per question. */
  const answersFor = async (s: Stay): Promise<Map<string, Bar>[]> => {
    const source = priceSourceOf(
      currentSymbolFor({ symbol: s.symbol, from: s.from, to: addDays(s.to, 1) }),
    );
    const then = TICKERS_THEN.find((t) => t.symbol === s.symbol && t.from === s.from);
    const segments = then?.segments ?? source?.segments;
    if (!segments)
      return Promise.all([ask(s.symbol, s.from, s.to, s.to), ask(s.symbol, s.from, s.to, s.from)]);
    // Put together by hand: each part from its own ticker, as of its own day.
    let from = '0000-01-01';
    const parts: Promise<Map<string, Bar>>[] = [];
    for (const p of segments) {
      const until = p.until ? addDays(p.until, -1) : (source?.last ?? '9999-12-31');
      const a = from > s.from ? from : s.from;
      const b = until < s.to ? until : s.to;
      // Asked without a day, a symbol of this list would be answered from this list.
      if (a <= b) parts.push(ask(p.ticker, a, b, p.asOf ?? b));
      from = p.until ?? from;
    }
    return [new Map((await Promise.all(parts)).flatMap((m) => [...m]))];
  };
  const found: { stay: Stay; days: ReturnType<typeof stayDays> }[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (let k = next++; k < stays.length; k = next++) {
        const s = stays[k] as Stay;
        const mine = s.instrumentId === null ? new Map() : await barsOf(s.instrumentId);
        const days = tradingDays(s.from, s.to);
        // Asked as of a day, Alpaca's bars still hold the stray prints the store takes off (N921).
        const served = (m: Map<string, Bar>) => {
          const name = s.heldAs;
          return name === null
            ? m
            : new Map([...m].map(([day, b]) => [day, correctedDay(name, day, b)]));
        };
        const answers = (await answersFor(s)).map(served);
        let got = stayDays(days, mine, answers);
        // A stay of years: days that neither end speaks for are asked as of themselves.
        const silent = rangesOf(s, got).filter(
          (r) => r.finding === 'vendor has none' || r.finding === 'only in the store',
        );
        if (silent.length && answers.length > 1) {
          for (const r of silent.slice(0, 20))
            answers.push(served(await ask(s.symbol, s.from, s.to, r.from)));
          got = stayDays(days, mine, answers);
        }
        found[k] = { stay: s, days: got };
      }
    }),
  );
  const ranges = found.flatMap((f) => rangesOf(f.stay, f.days));
  let right = 0;
  for (const f of found) right += f.days.filter((d) => d.finding === 'right').length;
  const groups: IndexDays['groups'] = [];
  for (const group of [...new Set(stays.map((s) => s.group))].sort()) {
    const mine = stays.filter((s) => s.group === group);
    const twice = new Map<string, { day: string; finding: 'twice'; detail: string }[]>();
    const sizes: number[] = [];
    for (const day of tradingDays(input.from, input.to)) {
      const members = await Promise.all(
        mine
          .filter((s) => s.from <= day && day <= s.to)
          .map(async (s) => ({
            symbol: s.symbol,
            instrumentId: s.instrumentId,
            bar: s.instrumentId === null ? undefined : (await barsOf(s.instrumentId)).get(day),
          })),
      );
      sizes.push(members.length);
      for (const [a, b] of twiceOn(members)) {
        const key = `${a} and ${b}`;
        twice.set(key, [...(twice.get(key) ?? []), { day, finding: 'twice', detail: key }]);
      }
    }
    for (const [key, days] of twice)
      ranges.push(...rangesOf({ group, symbol: key, heldAs: null }, days));
    groups.push({
      group,
      stays: mine.length,
      memberDays: sizes.reduce((a, b) => a + b, 0),
      fewest: Math.min(...sizes),
      most: Math.max(...sizes),
    });
  }
  for (const r of ranges)
    r.why =
      (input.explained ?? EXPLAINED_DAYS).find(
        (e) => e.symbol === r.symbol && e.finding === r.finding && e.from <= r.from && r.to <= e.to,
      )?.why ?? null;
  tolerateDays(ranges);
  return { from: input.from, to: input.to, groups, stays, right, ranges, requests };
}

/** Findings a membership may have a few days of a year within T1 (N884). */
const TOLERATED: readonly DayRange['finding'][] = ['missing', 'only in the store', 'twice'];

/**
 * N884 (ADR 0225): a membership's missing days, days only the store has and days its company is
 * counted twice pass while there are at most `membershipDaysPerYear` of them in any calendar year
 * (all such findings of that ticker together). Another company's prices still stop at once.
 */
export function tolerateDays(ranges: DayRange[]): void {
  const by = new Map<string, DayRange[]>();
  for (const r of ranges)
    if (!r.why && TOLERATED.includes(r.finding)) {
      const key = `${r.group}|${r.symbol}`;
      by.set(key, [...(by.get(key) ?? []), r]);
    }
  const limit = TOLERANCES.t1.membershipDaysPerYear;
  for (const list of by.values()) {
    const days = list.flatMap((r) => tradingDays(r.from, r.to));
    if (oneSideWithin(days, TOLERANCES, limit))
      for (const r of list) r.why = `Within tolerance: at most ${limit} such days a year (N884)`;
  }
}

const daysIn = (ranges: readonly DayRange[]) => ranges.reduce((n, r) => n + r.days, 0);

/** The three counts, then every open case and every explained one. */
export function indexDaysText(r: IndexDays): string[] {
  const of = (...kinds: DayRange['finding'][]) => ranges(r, kinds);
  const count = (list: readonly DayRange[]) =>
    `${daysIn(list.filter((x) => !x.why))} open, ${daysIn(list.filter((x) => x.why))} explained`;
  return [
    ...r.groups.map(
      (g) =>
        `${g.group}: ${g.stays} stays, ${g.memberDays} member-days from ${r.from} to ${r.to}, ` +
        `${g.fewest} to ${g.most} members a day.`,
    ),
    `Member-days whose bar is the company's: ${r.right}.`,
    `1. Member-days without a bar: ${count(of('missing', 'vendor has none'))}.`,
    `2. Member-days with a bar that is not Alpaca's as of the stay: ${count(
      of('other prices', 'only in the store', 'two companies'),
    )}; another volume alone: ${count(of('volume'))}.`,
    `3. Member-days counted twice: ${count(of('twice'))}.`,
    'Open cases:',
    ...r.ranges.filter((x) => !x.why).map(rangeText),
    'Explained:',
    ...r.ranges.filter((x) => x.why).map(rangeText),
  ];
}
const ranges = (r: IndexDays, kinds: readonly DayRange['finding'][]) =>
  r.ranges.filter((x) => kinds.includes(x.finding));

/** Whether nothing is open. */
export const indexDaysClean = (r: IndexDays): boolean => r.ranges.every((x) => x.why !== null);

/** One range of days, in a line. */
const rangeText = (x: DayRange): string =>
  `  ${x.group} ${x.symbol}${x.heldAs && x.heldAs !== x.symbol ? ` (read as ${x.heldAs})` : ''}` +
  ` ${x.from} to ${x.to}, ${x.days} days: ${x.finding}${x.detail ? `, ${x.detail}` : ''}` +
  (x.why ? `. ${x.why}` : '');

/**
 * What the nightly check tells the app (N879, N880): a line a stay, whichever index it was in. Days
 * for which Alpaca has no bar either raise nothing: a list keeps a member some days after a takeover.
 * Nor does another volume at the same prices, which Alpaca changes now and then.
 */
export function membersReport(
  r: IndexDays,
): NonNullable<MarketStorePriceCheck['members']> & { open: string[] } {
  const stays = new Set(r.stays.map((s) => `${s.symbol}|${s.from}|${s.to}`)).size;
  const open = r.ranges.filter(
    (x) => !x.why && x.finding !== 'vendor has none' && x.finding !== 'volume',
  );
  const lines = (ranges: readonly (DayRange & { why: string | null })[]) => {
    const by = new Map<string, { symbol: string; from: string; to: string; days: number }>();
    const group = new Map<string, string>();
    for (const x of ranges) {
      const stay =
        r.stays.find(
          (s) => s.group === x.group && s.symbol === x.symbol && s.from <= x.from && x.to <= s.to,
        ) ?? x;
      const key = `${x.symbol}|${stay.from}|${stay.to}`;
      // The same stay in the other index has the same days.
      if ((group.get(key) ?? x.group) !== x.group) continue;
      group.set(key, x.group);
      const line = by.get(key) ?? { symbol: x.symbol, from: stay.from, to: stay.to, days: 0 };
      by.set(key, { ...line, days: line.days + x.days });
    }
    return [...by.values()];
  };
  const none = r.ranges.filter((x) => x.why || x.finding === 'vendor has none');
  return {
    stays,
    differing: lines(open).slice(0, MARKET_STORE_DIFFERENCES_MAX),
    known: none
      .flatMap((x) =>
        lines([x]).map((l) => ({
          ...l,
          why: (x.why ?? `Alpaca has no bar either from ${x.from} to ${x.to}`).slice(0, 200),
        })),
      )
      .filter(
        (l, k, all) =>
          all.findIndex((o) => o.symbol === l.symbol && o.to === l.to && o.why === l.why) === k,
      )
      .slice(-60),
    failed: null,
    open: open.map(rangeText),
  };
}

/** Every range as CSV lines, a heading first. */
export function indexDaysCsv(r: IndexDays): string {
  const text = (s: string | null) =>
    s && /[",]/.test(s) ? `"${s.replaceAll('"', '""')}"` : (s ?? '');
  return `${[
    'index,ticker,read_as,finding,from,to,days,detail,explained',
    ...r.ranges.map((x) =>
      [x.group, x.symbol, x.heldAs, x.finding, x.from, x.to, String(x.days), x.detail, x.why]
        .map(text)
        .join(','),
    ),
  ].join('\n')}\n`;
}
