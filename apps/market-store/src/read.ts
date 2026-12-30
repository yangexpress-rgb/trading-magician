import {
  AlpacaRequestError,
  BarsNotHeldError,
  createAlpacaHistory,
  fetchOptionBars,
  fetchOptionContracts,
  fetchOptionOpeningVwap,
  type AlpacaClient,
} from '@tm/alpaca';
import {
  addDays,
  nyDate,
  regularSession,
  type BarRequest,
  type BarSeries,
  type HistoricalDataProvider,
  type PriceAdjustment,
} from '@tm/domain';
import {
  adjustBars,
  minuteShares,
  rawToVendor,
  type Adjustment,
  type Rounding,
  type StoredBar,
} from './adjust';
import { lastFinalDay, lastTradingDayOnOrBefore } from './coverage';
import { currentStoreVersion, type Sql } from './db';
import { dayStart, firstDailyDays } from './earlier-share';
import { feedDay, multipliers, type EventFactors } from './factors';
import {
  aggregateBars,
  missingIntraday,
  readTickerRows,
  toStoredBar,
  type IntradayRow,
  type IntradaySeries,
  monthOf,
} from './intraday';
import { holderIndex, tickerOwners, withFormers, type TickerOwners } from './owners';
import { OPTION_BARS_FROM, optionThrough, type OptionBarSeries } from './options-store';
import { must } from './util';

/**
 * Reading the store as the app reads Alpaca (ADR 0223, decision 5: no vendor
 * call at run time). The store answers the two Alpaca market-data routes a
 * back test uses, `/v2/stocks/bars` (daily) and `/v2/stocks/auctions`, in
 * Alpaca's own JSON shape, and the app's own Alpaca code
 * (`createAlpacaHistory` from @tm/alpaca, with the official opening auction
 * as the back tests ask, N663) turns them into bars. So the bar shape,
 * session times, the auction open and its adjustment, decimal handling, the
 * warnings and the data version's digest are the same code as on Railway;
 * only the numbers' source differs. Adjusted numbers are raw × factors,
 * rounded per the store's settings (`compare` checks them against Alpaca's).
 *
 * A symbol the store does not hold is refused (404), never answered empty,
 * so a run cannot quietly lose an instrument.
 */

export class NotInStoreError extends BarsNotHeldError {
  constructor(symbols: readonly string[]) {
    super(
      `the Mac Studio's market store does not hold ${symbols.join(', ')} yet. ` +
        'Its nightly update adds every stock and ETF the app lists',
    );
    this.name = 'NotInStoreError';
  }
}

/**
 * Intraday bars or option bars the store has not been filled with for part of
 * the asked range (a backfill not run or not finished): refused, like an
 * unknown symbol, so a run never reads a hole as "no trades".
 */
export class NotHeldError extends BarsNotHeldError {
  constructor(what: string) {
    super(`Not held by the market store: ${what}`);
    this.name = 'NotHeldError';
  }
}

type Query = Record<string, string | number | boolean | undefined>;

/** Alpaca's page size bounds: default 1,000, at most 10,000. */
const pageLimit = (q: Query) => Math.max(1, Math.min(10_000, Number(q.limit ?? 1_000) || 1_000));

/** Page tokens: where the next page starts (symbol index, last time sent). Opaque to callers. */
interface Cursor {
  i: number;
  ts?: number;
  t?: string;
}
const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString('base64url');
function decodeCursor(token: unknown): Cursor {
  if (token === undefined || token === null || token === '') return { i: 0 };
  try {
    const c = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8')) as Cursor;
    if (Number.isInteger(c.i) && c.i >= 0) return c;
  } catch {
    // fall through
  }
  throw new AlpacaRequestError(422, undefined, 'The page token is not one the store gave');
}

const symbolList = (q: Query, key = 'symbols') => [
  ...new Set(
    String(q[key] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  ),
];

const ADJUSTMENTS = new Set<Adjustment>(['raw', 'split', 'all']);

interface Resolved {
  symbol: string;
  instrumentId: number;
}

async function findSymbols(sql: Sql, symbols: readonly string[], day: string) {
  const rows = await sql<{ symbol: string; instrument_id: string; current: boolean }[]>`
    SELECT i.symbol, i.instrument_id, true AS current FROM store.instrument i
    WHERE i.symbol IN ${sql(symbols as string[])} AND i.ticker_of IS NULL
    UNION ALL
    SELECT h.symbol, h.instrument_id, false FROM store.symbol_history h
    WHERE h.symbol IN ${sql(symbols as string[])}
      AND h.valid_from <= ${day} AND (h.valid_to IS NULL OR h.valid_to >= ${day})`;
  const out = new Map<string, Resolved>();
  for (const r of rows.sort((a, b) => Number(b.current) - Number(a.current))) {
    if (!out.has(r.symbol))
      out.set(r.symbol, { symbol: r.symbol, instrumentId: Number(r.instrument_id) });
  }
  return out;
}

async function resolveSymbols(sql: Sql, symbols: readonly string[], day: string) {
  const out = await findSymbols(sql, symbols, day);
  const missing = symbols.filter((s) => !out.has(s));
  if (missing.length) throw new NotInStoreError(missing);
  return out;
}

/** The instruments whose daily history was never read to the end (no coverage row, N834). */
async function unreadDaily(sql: Sql, ids: readonly number[]): Promise<number[]> {
  if (ids.length === 0) return [];
  const rows = await sql<{ id: string }[]>`
    SELECT instrument_id AS id FROM store.coverage
     WHERE series = 'bar_1d' AND instrument_id IN ${sql(ids as number[])}`;
  const read = new Set(rows.map((r) => Number(r.id)));
  return ids.filter((id) => !read.has(id));
}

/** What the store lacks of the bars a back test will ask for (N834). */
export interface LackingBars {
  /** Symbols the store has no instrument for. */
  unknown: string[];
  /** Instruments whose daily history (raw or adjusted) is not held. */
  daily: Resolved[];
  /**
   * N836: instruments whose daily bars were last read before the last session asked for, with
   * the earliest day any of them was read through; null when none is behind.
   */
  behind: { readThrough: string; instruments: Resolved[] } | null;
  /** Instruments with a month of minute bars not held, over the days asked. */
  intraday: { series: IntradaySeries; from: string; to: string; instruments: Resolved[] }[];
}

/** The last session of a run's days whose bars are final: what the store must have read through. */
const lastSessionOf = (to: string, final: string) =>
  lastTradingDayOnOrBefore(to < final ? to : final);

/**
 * Instruments held, but read only up to a day before the last session a run asks for (N836).
 * Their bars would end early and the run would complete as if the days after had not happened.
 * The day read through is what counts, not the last bar: a delisted stock has none to come.
 */
async function behindDaily(
  sql: Sql,
  requests: readonly BarRequest[],
  known: ReadonlyMap<string, Resolved>,
  unread: ReadonlySet<number>,
  final: string,
): Promise<LackingBars['behind']> {
  const wanted = new Map<number, string>();
  for (const r of requests) {
    const id = known.get(r.symbol)?.instrumentId;
    if (id === undefined || unread.has(id)) continue;
    const day = lastSessionOf(r.to, final);
    if (day > (wanted.get(id) ?? '')) wanted.set(id, day);
  }
  if (wanted.size === 0) return null;
  const done = (await currentStoreVersion(sql))?.version ?? 0;
  const rows = await sql<{ id: string; through: string; version: string | null }[]>`
    SELECT instrument_id AS id, wanted_to::text AS through, store_version AS version
      FROM store.coverage
     WHERE series = 'bar_1d' AND instrument_id IN ${sql([...wanted.keys()])}`;
  // Read by a version that never finished: its adjusted bars are not served, so read again.
  const late = rows.filter(
    (r) => r.through < (wanted.get(Number(r.id)) ?? '') || Number(r.version ?? 0) > done,
  );
  if (late.length === 0) return null;
  const ids = new Set(late.map((r) => Number(r.id)));
  return {
    readThrough: late.map((r) => r.through).sort()[0] as string,
    instruments: [...known.values()].filter((r) => ids.has(r.instrumentId)),
  };
}

/**
 * The last day every one of a run's stocks was read through (N836), for its "data through": a
 * run can bring only its own stocks up to date, and the store's own day then stays behind.
 */
export async function readThroughOf(
  sql: Sql,
  symbols: readonly string[],
  day: string,
): Promise<string | null> {
  if (symbols.length === 0) return null;
  const ids = [...(await findSymbols(sql, symbols, day)).values()].map((r) => r.instrumentId);
  if (ids.length === 0) return null;
  const [row] = await sql<{ through: string | null }[]>`
    SELECT min(wanted_to)::text AS through FROM store.coverage
     WHERE series = 'bar_1d' AND instrument_id IN ${sql(ids)}`;
  return row?.through ?? null;
}

export async function lackingBars(
  sql: Sql,
  requests: readonly BarRequest[],
  options: { fiveMinute?: 'aggregate' | 'stored'; now?: () => Date } = {},
): Promise<LackingBars> {
  const at = (options.now ?? (() => new Date()))();
  const symbols = [...new Set(requests.map((r) => r.symbol))];
  const known = new Map<string, Resolved>();
  const unknown: string[] = [];
  if (symbols.length) {
    const found = await findSymbols(sql, symbols, nyDate(at));
    for (const s of symbols) {
      const r = found.get(s);
      if (r) known.set(s, r);
      else unknown.push(s);
    }
  }
  const ids = [...new Set([...known.values()].map((r) => r.instrumentId))];
  const unread = new Set(await unreadDaily(sql, ids));
  if (ids.length) {
    // Bars held raw but not adjusted are refused too (N823). A run reads the adjusted bars of the
    // newest finished version, so those stored only by a fetch cut short after it do not count.
    const asOf = (await currentStoreVersion(sql))?.version ?? 0;
    const adjusted = (adjustment: 'split' | 'all') => sql`(
      EXISTS (SELECT 1 FROM store.bar_1d_adj a WHERE a.instrument_id = i.id
                 AND a.adjustment = ${adjustment} AND a.version <= ${asOf})
      OR EXISTS (SELECT 1 FROM store.bar_1d_adj_prior p WHERE p.instrument_id = i.id
                    AND p.adjustment = ${adjustment} AND p.version <= ${asOf}
                    AND p.replaced_in > ${asOf}))`;
    const rows = await sql<{ id: string }[]>`
      SELECT i.id FROM unnest(${sql.array(ids)}::bigint[]) AS i(id)
       WHERE EXISTS (SELECT 1 FROM store.bar_1d_raw r WHERE r.instrument_id = i.id)
         AND NOT (${adjusted('split')} AND ${adjusted('all')})`;
    for (const r of rows) unread.add(Number(r.id));
  }
  const intraday = new Map<string, LackingBars['intraday'][number]>();
  const final = lastFinalDay(at);
  const behind = await behindDaily(sql, requests, known, unread, final);
  for (const r of requests) {
    // 1-minute runs (N945, N946) read the stored minutes as they are.
    // N955: 15-, 30-minute and 4-hour bars are built from the stored minutes too.
    if (!MINUTE_BUILT.has(r.interval)) continue;
    const series: IntradaySeries =
      r.interval === '5m' && options.fiveMinute === 'stored' ? 'bar_5m' : 'bar_1m';
    // The app's Alpaca code asks two days past the end, to be sure of the last session.
    const wantedTo = addDays(r.to, 2);
    const to = wantedTo < final ? wantedTo : final;
    if (r.from > to) continue;
    const key = `${series}|${r.from}|${to}`;
    const g = intraday.get(key) ?? { series, from: r.from, to, instruments: [] };
    const inst = known.get(r.symbol);
    if (inst && !g.instruments.some((x) => x.instrumentId === inst.instrumentId))
      g.instruments.push(inst);
    intraday.set(key, g);
  }
  const lacking: LackingBars['intraday'] = [];
  for (const g of intraday.values()) {
    const missing = new Set(
      (
        await missingIntraday(
          sql,
          g.series,
          g.instruments.map((i) => i.instrumentId),
          g.from,
          g.to,
          final,
        )
      ).map((m) => m.instrumentId),
    );
    const instruments = g.instruments.filter((i) => missing.has(i.instrumentId));
    if (instruments.length) lacking.push({ ...g, instruments });
  }
  return {
    unknown,
    daily: [...known.values()].filter((r) => unread.has(r.instrumentId)),
    behind,
    intraday: lacking,
  };
}

async function currentEvents(sql: Sql, ids: readonly number[]) {
  const rows = await sql<
    {
      instrument_id: string;
      ex_date: string;
      split_ratio: string;
      dividend_factor: string;
      spinoff_factor: string;
      status: EventFactors['status'];
    }[]
  >`SELECT f.instrument_id, f.ex_date::text AS ex_date, f.split_ratio::text AS split_ratio,
           f.dividend_factor::text AS dividend_factor, f.spinoff_factor::text AS spinoff_factor,
           f.status
      FROM store.factor f
      JOIN store.factor_set s ON s.instrument_id = f.instrument_id AND s.set_no = f.set_no
     WHERE s.is_current AND f.instrument_id IN ${sql(ids as number[])}`;
  const out = new Map<number, EventFactors[]>();
  for (const r of rows) {
    const id = Number(r.instrument_id);
    out.set(id, [
      ...(out.get(id) ?? []),
      {
        exDate: r.ex_date,
        splitRatio: r.split_ratio,
        dividendFactor: r.dividend_factor,
        spinoffFactor: r.spinoff_factor,
        status: r.status,
      },
    ]);
  }
  return out;
}

/**
 * The events of a ticker's holder and its former owners together (N837): Alpaca adjusts a
 * ticker's whole series for every event under it, so the bars served by ticker are too.
 */
export async function tickerEvents(sql: Sql, owners: TickerOwners, holders: readonly number[]) {
  const holderOf = holderIndex(owners, holders);
  const out = new Map<number, EventFactors[]>();
  for (const [id, events] of await currentEvents(sql, [...holderOf.keys()])) {
    const holder = holderOf.get(id) as number;
    out.set(holder, [...(out.get(holder) ?? []), ...events]);
  }
  return out;
}

export interface StoreReadOptions {
  rounding: Rounding;
  /** The day actions count up to (an ex-date after it is not applied yet). Default: today, on the feed's date (N926). */
  now?: () => Date;
  /**
   * Where 5-minute bars come from (N818): built from the stored 1-minute bars
   * (`aggregate`, the default) or Alpaca's own stored 5Min bars (`stored`);
   * `compare-5m` decides which matches Alpaca.
   */
  fiveMinute?: 'aggregate' | 'stored';
  /**
   * N825: read adjusted daily bars as they stood in this store version (the one a back test
   * records), not the newest values. Without it the newest values are read.
   */
  asOfVersion?: () => number | null;
  /** Intraday prices as they are before rounding: how the price check tells a tie (N865). */
  unrounded?: boolean;
}

/** The split ratio that applies to a bar's New York day. */
function splitOn(events: readonly EventFactors[], asOf: string) {
  return (ts: number) =>
    must(multipliers([nyDate(new Date(ts))], events, asOf)[0], 'multiplier').split;
}

/** The bar sizes built from the stored 1-minute bars, in minutes. */
const BUILT_MINUTES = { '5Min': 5, '15Min': 15, '30Min': 30 } as const;
/** Bar sizes read from the stored minutes (N818, N844, N955); weekly ones come from daily bars. */
const MINUTE_BUILT: ReadonlySet<string> = new Set(['1m', '5m', '15m', '30m', '1h', '4h']);

/** The store as the slice of Alpaca's API that the app's history and options code calls. */
export function storeTransport(
  sql: Sql,
  options: StoreReadOptions,
): Pick<AlpacaClient, 'data' | 'trading'> {
  const now = options.now ?? (() => new Date());

  /**
   * 1-minute, 5-minute and 30-minute (joined to hours by the app's Alpaca code, N844, N847) bars in Alpaca's shape and paging (N818): symbols in
   * name order, each one's bars oldest first, at most `limit` a page, a page
   * token while more may follow. Adjusted like the daily bars (raw × the
   * current factors of each bar's New York day).
   */
  async function intraday(query: Query, timeframe: '1Min' | '5Min' | '15Min' | '30Min') {
    const adjustment = String(query.adjustment ?? 'raw') as Adjustment;
    if (!ADJUSTMENTS.has(adjustment)) {
      throw new AlpacaRequestError(422, undefined, `Adjustment ${adjustment} is not served`);
    }
    // 30-minute bars are always built: the store keeps none of Alpaca's own (N844).
    const minutes =
      timeframe === '1Min' ||
      (timeframe === '5Min' && (options.fiveMinute ?? 'aggregate') === 'stored')
        ? null
        : BUILT_MINUTES[timeframe];
    const series: IntradaySeries = timeframe === '1Min' || minutes ? 'bar_1m' : 'bar_5m';
    const symbols = symbolList(query).sort();
    const start = Date.parse(String(query.start));
    const end = query.end ? Date.parse(String(query.end)) : now().getTime();
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      throw new AlpacaRequestError(422, undefined, 'start and end must be RFC 3339 times');
    }
    const asOf = nyDate(now());
    const actionsTo = feedDay(now());
    const resolved = await resolveSymbols(sql, symbols, asOf);
    const ids = [...new Set([...resolved.values()].map((r) => r.instrumentId))];
    const owners = await tickerOwners(sql, ids);
    const lastDay = nyDate(new Date(Math.min(end, now().getTime())));
    const firstDay = nyDate(new Date(start));
    if (firstDay <= lastDay) {
      const missing = await missingIntraday(
        sql,
        series,
        ids,
        firstDay,
        lastDay,
        lastFinalDay(now()),
      );
      if (missing.length) {
        const byId = new Map([...resolved.values()].map((r) => [r.instrumentId, r.symbol]));
        const shown = missing
          .slice(0, 5)
          .map((m) => `${byId.get(m.instrumentId) ?? m.instrumentId} ${m.month}`);
        throw new NotHeldError(
          `${series === 'bar_1m' ? '1-minute' : '5-minute'} bars for ${shown.join(', ')}` +
            (missing.length > 5 ? ` and ${missing.length - 5} more symbol-months` : ''),
        );
      }
    }
    const limit = pageLimit(query);
    const cursor = decodeCursor(query.page_token);
    // N902: minutes of an earlier share under the ticker are not served with the present one's.
    const firsts = await firstDailyDays(sql, owners, ids);
    const events = adjustment === 'raw' ? new Map() : await tickerEvents(sql, owners, ids);
    const out: Record<string, unknown[]> = {};
    let count = 0;
    let next: Cursor | null = null;
    for (let i = cursor.i; i < symbols.length && count < limit; i++) {
      const symbol = symbols[i] as string;
      const r = resolved.get(symbol);
      if (!r) continue;
      const remaining = limit - count;
      const ownerIds = withFormers(owners, [r.instrumentId]);
      const mine = events.get(r.instrumentId) ?? [];
      const present = firsts.get(r.instrumentId);
      const begin =
        present !== undefined && present > firstDay && present <= lastDay
          ? dayStart(present)
          : start;
      let shares = new Map<number, number>();
      let rows: IntradayRow[];
      let more: boolean;
      if (minutes) {
        // Whole buckets only: Alpaca's 5Min bar at t holds minutes [t, t + 5), its 30Min bar
        // [t, t + 30).
        const size = minutes * 60_000;
        const first =
          i === cursor.i && cursor.ts !== undefined
            ? cursor.ts + size
            : Math.ceil(begin / size) * size;
        const last = Math.floor(end / size) * size + size - 1;
        const want = (remaining + 1) * minutes;
        const read = await readTickerRows(sql, 'bar_1m', ownerIds, first, last, want, true);
        const buckets = aggregateBars(read, minutes);
        more = read.length === want;
        if (more) buckets.pop();
        rows = buckets.slice(0, remaining);
        more = more || buckets.length > remaining;
        if (mine.length && options.rounding.roundVolume)
          shares = minuteShares(read, size, splitOn(mine, actionsTo));
      } else {
        const first = i === cursor.i && cursor.ts !== undefined ? cursor.ts : begin;
        const inclusive = !(i === cursor.i && cursor.ts !== undefined);
        const got = await readTickerRows(
          sql,
          series,
          ownerIds,
          first,
          end,
          remaining + 1,
          inclusive,
        );
        more = got.length > remaining;
        rows = got.slice(0, remaining);
      }
      if (rows.length) {
        const stored = rows.map(toStoredBar);
        // N843: Railway reads Alpaca's own adjusted bars, so these are rounded as Alpaca rounds.
        const bars = adjustBars(stored, mine, adjustment, actionsTo, {
          ...options.rounding,
          ...(options.unrounded ? { priceDecimals: null } : {}),
          asAlpaca: !options.unrounded,
        });
        rows.forEach((row, k) => {
          const v = shares.get(row.ts);
          const b = bars[k];
          if (b && v !== undefined) b.v = v;
        });
        out[symbol] = bars;
        count += rows.length;
      }
      if (more) {
        next = { i, ts: (rows.at(-1) as IntradayRow).ts };
        break;
      }
      if (count >= limit && i + 1 < symbols.length) next = { i: i + 1 };
    }
    return { bars: out, next_page_token: next ? encodeCursor(next) : null };
  }

  async function bars(query: Query) {
    if (
      query.timeframe === '1Min' ||
      query.timeframe === '5Min' ||
      query.timeframe === '15Min' ||
      query.timeframe === '30Min'
    ) {
      return intraday(query, query.timeframe);
    }
    if (query.timeframe !== '1Day') {
      throw new BarsNotHeldError(
        "the Mac Studio's market store serves daily, 30-, 15-, 5- and 1-minute bars only (larger ones are joined from these)",
      );
    }
    const adjustment = String(query.adjustment ?? 'raw') as Adjustment;
    if (!ADJUSTMENTS.has(adjustment)) {
      throw new AlpacaRequestError(422, undefined, `Adjustment ${adjustment} is not served`);
    }
    const symbols = String(query.symbols ?? '')
      .split(',')
      .filter(Boolean);
    const start = Date.parse(String(query.start));
    const end = query.end ? Date.parse(String(query.end)) : now().getTime();
    const asOf = nyDate(now());
    const actionsTo = feedDay(now());
    const resolved = await resolveSymbols(sql, symbols, asOf);
    const ids = [...new Set([...resolved.values()].map((r) => r.instrumentId))];
    const unread = await unreadDaily(sql, ids);
    if (unread.length)
      throw new NotHeldError(
        `daily bars for ${[...resolved.values()]
          .filter((r) => unread.includes(r.instrumentId))
          .map((r) => r.symbol)
          .join(', ')}`,
      );
    // One series per ticker, as Alpaca serves it: its former owners' days, then the holder's.
    const owners = await tickerOwners(sql, ids);
    const holderOf = holderIndex(owners, ids);
    const all = [...holderOf.keys()];
    const fromDay = addDays(new Date(start).toISOString().slice(0, 10), -1);
    const toDay = addDays(new Date(end).toISOString().slice(0, 10), 1);
    const rows = await sql<(StoredBar & { instrument_id: string })[]>`
      SELECT instrument_id, day::text AS day, t, o::text AS o, h::text AS h, l::text AS l,
             c::text AS c, v::text AS v, n::text AS n, vw::text AS vw
        FROM store.bar_1d_raw
       WHERE instrument_id IN ${sql(all)} AND day BETWEEN ${fromDay} AND ${toDay}
       ORDER BY day`;
    // N823: adjusted daily bars are Alpaca's own, as served, not raw × factors. An instrument
    // held raw but not yet adjusted (its adjusted backfill has not run) is refused, never
    // computed: a back test reads exactly what Railway's reads or nothing.
    if (adjustment !== 'raw') {
      const asOf = options.asOfVersion?.() ?? null;
      const adj =
        asOf === null
          ? await sql<(StoredBar & { instrument_id: string })[]>`
        SELECT instrument_id, day::text AS day, t, o::text AS o, h::text AS h, l::text AS l,
               c::text AS c, v::text AS v, n::text AS n, vw::text AS vw
          FROM store.bar_1d_adj
         WHERE instrument_id IN ${sql(all)} AND adjustment = ${adjustment}
           AND day BETWEEN ${fromDay} AND ${toDay}
         ORDER BY day`
          : // N825: the values current in version `asOf`: stored at or before it and not
            // replaced by then (a replaced value is in bar_1d_adj_prior with the version that
            // replaced it).
            await sql<(StoredBar & { instrument_id: string })[]>`
        SELECT instrument_id, day::text AS day, t, o::text AS o, h::text AS h, l::text AS l,
               c::text AS c, v::text AS v, n::text AS n, vw::text AS vw
          FROM (
            SELECT instrument_id, day, t, o, h, l, c, v, n, vw FROM store.bar_1d_adj
             WHERE instrument_id IN ${sql(all)} AND adjustment = ${adjustment}
               AND day BETWEEN ${fromDay} AND ${toDay} AND version <= ${asOf}
            UNION ALL
            SELECT instrument_id, day, t, o, h, l, c, v, n, vw FROM store.bar_1d_adj_prior
             WHERE instrument_id IN ${sql(all)} AND adjustment = ${adjustment}
               AND day BETWEEN ${fromDay} AND ${toDay}
               AND version <= ${asOf} AND replaced_in > ${asOf}
          ) x
         ORDER BY day`;
      const adjById = new Map<number, StoredBar[]>();
      for (const x of adj) {
        const t = Date.parse(x.t);
        const id = holderOf.get(Number(x.instrument_id)) as number;
        const list = adjById.get(id) ?? [];
        if (!adjById.has(id)) adjById.set(id, list);
        if (t >= start && t <= end) list.push(x);
      }
      const heldRaw = new Set(rows.map((x) => holderOf.get(Number(x.instrument_id))));
      const missing = [...resolved.values()].filter(
        (r) => heldRaw.has(r.instrumentId) && !adjById.has(r.instrumentId),
      );
      if (missing.length)
        throw new NotHeldError(
          `${adjustment}-adjusted daily bars for ${missing.map((r) => r.symbol).join(', ')}`,
        );
      const out: Record<string, unknown[]> = {};
      for (const r of resolved.values()) {
        const list = adjById.get(r.instrumentId);
        if (list?.length) out[r.symbol] = list.map(rawToVendor);
      }
      return { bars: out, next_page_token: null };
    }
    const events = adjustment === 'raw' ? new Map() : await tickerEvents(sql, owners, ids);
    const byId = new Map<number, StoredBar[]>();
    for (const r of rows) {
      const t = Date.parse(r.t);
      if (t < start || t > end) continue;
      const id = holderOf.get(Number(r.instrument_id)) as number;
      const list = byId.get(id);
      if (list) list.push(r);
      else byId.set(id, [r]);
    }
    const out: Record<string, unknown[]> = {};
    for (const r of resolved.values()) {
      const list = byId.get(r.instrumentId);
      if (!list?.length) continue;
      out[r.symbol] = adjustBars(
        list,
        events.get(r.instrumentId) ?? [],
        adjustment,
        actionsTo,
        options.rounding,
      );
    }
    return { bars: out, next_page_token: null };
  }

  async function auctions(query: Query) {
    const symbols = String(query.symbols ?? '')
      .split(',')
      .filter(Boolean);
    const resolved = await resolveSymbols(sql, symbols, nyDate(now()));
    const ids = [...new Set([...resolved.values()].map((r) => r.instrumentId))];
    const holderOf = holderIndex(await tickerOwners(sql, ids), ids);
    const rows = await sql<
      { instrument_id: string; d: string; open_prints: unknown; close_prints: unknown }[]
    >`SELECT instrument_id, d, open_prints, close_prints FROM store.auction_1d_raw
       WHERE instrument_id IN ${sql([...holderOf.keys()])}
         AND day BETWEEN ${String(query.start)} AND ${String(query.end)}
       ORDER BY day`;
    const byId = new Map<number, unknown[]>();
    for (const r of rows) {
      const id = holderOf.get(Number(r.instrument_id)) as number;
      const day: Record<string, unknown> = { d: r.d };
      if (r.open_prints !== null) day.o = r.open_prints;
      if (r.close_prints !== null) day.c = r.close_prints;
      const list = byId.get(id);
      if (list) list.push(day);
      else byId.set(id, [day]);
    }
    const out: Record<string, unknown[]> = {};
    for (const r of resolved.values()) {
      const list = byId.get(r.instrumentId);
      if (list?.length) out[r.symbol] = list;
    }
    return { auctions: out, next_page_token: null };
  }

  /**
   * Alpaca's option contracts list (N818) from the store: active and expired
   * as of today (a contract past its expiry is inactive), filtered as asked,
   * in symbol order with Alpaca's paging. An underlying whose contracts were
   * never listed is refused.
   */
  async function contracts(query: Query) {
    const underlyings = symbolList(query, 'underlying_symbols');
    if (!underlyings.length) throw new AlpacaRequestError(422, undefined, 'underlying_symbols');
    const listed = new Set(
      (
        await sql<{ underlying: string }[]>`
          SELECT underlying FROM store.option_progress
           WHERE series = 'contracts' AND unit = 'all' AND underlying IN ${sql(underlyings)}`
      ).map((r) => r.underlying),
    );
    const notListed = underlyings.filter((u) => !listed.has(u));
    if (notListed.length) throw new NotHeldError(`option contracts of ${notListed.join(', ')}`);
    const asOf = nyDate(now());
    const status = query.status === undefined ? null : String(query.status);
    const limit = pageLimit({ limit: query.limit ?? 100 });
    const after = query.page_token ? String(decodeCursor(query.page_token).t ?? '') : '';
    const gte = query.expiration_date_gte ? String(query.expiration_date_gte) : null;
    const lte = query.expiration_date_lte ? String(query.expiration_date_lte) : null;
    const sgte = query.strike_price_gte === undefined ? null : String(query.strike_price_gte);
    const slte = query.strike_price_lte === undefined ? null : String(query.strike_price_lte);
    const rows = await sql<
      {
        symbol: string;
        underlying_symbol: string;
        root_symbol: string | null;
        expiry: string;
        option_right: 'call' | 'put';
        strike: string;
        status: string | null;
        payload: Record<string, unknown>;
      }[]
    >`SELECT symbol, underlying_symbol, root_symbol, expiry::text AS expiry, option_right,
             strike::text AS strike, status, payload
        FROM store.option_contract
       WHERE underlying_symbol IN ${sql(underlyings)}
         AND symbol > ${after}
         AND (${gte}::date IS NULL OR expiry >= ${gte}::date)
         AND (${lte}::date IS NULL OR expiry <= ${lte}::date)
         AND (${sgte}::numeric IS NULL OR strike >= ${sgte}::numeric)
         AND (${slte}::numeric IS NULL OR strike <= ${slte}::numeric)
         AND (${status}::text IS NULL OR
              CASE WHEN expiry < ${asOf}::date OR status = 'inactive' THEN 'inactive' ELSE 'active' END
                = ${status}::text)
       ORDER BY symbol LIMIT ${limit + 1}`;
    const page = rows.slice(0, limit);
    return {
      option_contracts: page.map((r) => ({
        ...r.payload,
        symbol: r.symbol,
        underlying_symbol: r.underlying_symbol,
        root_symbol: r.root_symbol,
        expiration_date: r.expiry,
        type: r.option_right,
        strike_price: r.strike,
        status: r.expiry < asOf || r.status === 'inactive' ? 'inactive' : 'active',
      })),
      next_page_token:
        rows.length > limit
          ? encodeCursor({ i: 0, t: (page.at(-1) as { symbol: string }).symbol })
          : null,
    };
  }

  /**
   * Alpaca's option bars (N818): daily bars, and 30-minute bars of which the
   * store keeps each session's opening one only (what the app's
   * fetchOptionOpeningVwap reads). Unknown contracts, and contracts whose
   * expiry month was not filled for the asked days, are refused.
   */
  async function optionBars(query: Query) {
    const timeframe = String(query.timeframe ?? '');
    if (timeframe !== '1Day' && timeframe !== '30Min') {
      throw new AlpacaRequestError(422, undefined, 'The market store holds option bars by the day');
    }
    const series: OptionBarSeries = timeframe === '1Day' ? 'option_1d' : 'option_open30';
    const table =
      series === 'option_1d' ? 'store.option_bar_1d_raw' : 'store.option_bar_open30_raw';
    const symbols = symbolList(query).sort();
    const start = Date.parse(String(query.start));
    const end = query.end ? Date.parse(String(query.end)) : now().getTime();
    const known = await sql<
      { contract_id: string; symbol: string; underlying_symbol: string; expiry: string }[]
    >`SELECT contract_id, symbol, underlying_symbol, expiry::text AS expiry
        FROM store.option_contract WHERE symbol IN ${sql(symbols)}`;
    const bySymbol = new Map(known.map((k) => [k.symbol, k]));
    const unknown = symbols.filter((s) => !bySymbol.has(s));
    if (unknown.length)
      throw new NotHeldError(`option contracts ${unknown.slice(0, 5).join(', ')}`);
    // Each contract's expiry month must be filled through the asked end (or its expiry, or the
    // store's newest day, whichever is first).
    const through = (await optionThrough(sql, series)) ?? '0000-00-00';
    const endDay = nyDate(new Date(Math.min(end, now().getTime())));
    const ledger = await sql<{ underlying: string; unit: string; through: string }[]>`
      SELECT underlying, unit, through::text AS through FROM store.option_progress
       WHERE series = ${series} AND underlying IN ${sql([...new Set(known.map((k) => k.underlying_symbol))])}`;
    const done = new Map(ledger.map((l) => [`${l.underlying}|${l.unit}`, l.through]));
    const short: string[] = [];
    for (const k of known) {
      if (k.expiry < OPTION_BARS_FROM) continue;
      const need = [endDay, k.expiry, through].sort()[0] as string;
      const got = done.get(`${k.underlying_symbol}|${monthOf(k.expiry)}`);
      if (need >= OPTION_BARS_FROM && (got === undefined || got < need)) short.push(k.symbol);
    }
    if (short.length)
      throw new NotHeldError(
        `${timeframe} option bars for ${short.slice(0, 5).join(', ')}${short.length > 5 ? ` and ${short.length - 5} more` : ''}`,
      );
    const limit = pageLimit(query);
    const cursor = decodeCursor(query.page_token);
    const out: Record<string, unknown[]> = {};
    let count = 0;
    let next: Cursor | null = null;
    const fromDay = addDays(nyDate(new Date(start)), -1);
    const toDay = addDays(nyDate(new Date(end)), 1);
    for (let i = cursor.i; i < symbols.length && count < limit; i++) {
      const symbol = symbols[i] as string;
      const k = bySymbol.get(symbol) as (typeof known)[number];
      const after = i === cursor.i && cursor.t ? cursor.t : '';
      const remaining = limit - count;
      const rows = await sql<
        {
          t: string;
          o: string;
          h: string;
          l: string;
          c: string;
          v: string;
          n: string | null;
          vw: string | null;
        }[]
      >`SELECT t, o::text AS o, h::text AS h, l::text AS l, c::text AS c, v::text AS v,
               n::text AS n, vw::text AS vw
          FROM ${sql(table)}
         WHERE contract_id = ${k.contract_id} AND day BETWEEN ${fromDay} AND ${toDay}
           AND day > ${after ? optionDayOf(series, after) : '0001-01-01'}::date
         ORDER BY day`;
      const kept = rows.filter((r) => {
        const t = Date.parse(r.t);
        return t >= start && t <= end;
      });
      const pageRows = kept.slice(0, remaining);
      if (pageRows.length) {
        out[symbol] = pageRows.map((r) => ({
          t: r.t,
          o: Number(r.o),
          h: Number(r.h),
          l: Number(r.l),
          c: Number(r.c),
          v: Number(r.v),
          n: r.n === null ? undefined : Number(r.n),
          vw: r.vw === null ? undefined : Number(r.vw),
        }));
        count += pageRows.length;
      }
      if (kept.length > remaining) {
        next = { i, t: (pageRows.at(-1) as { t: string }).t };
        break;
      }
      if (count >= limit && i + 1 < symbols.length) next = { i: i + 1 };
    }
    return { bars: out, next_page_token: next ? encodeCursor(next) : null };
  }

  return {
    async data<T>(path: string, query: Query = {}): Promise<T> {
      if (path === '/v2/stocks/bars') return (await bars(query)) as T;
      if (path === '/v2/stocks/auctions') return (await auctions(query)) as T;
      if (path === '/v1beta1/options/bars') return (await optionBars(query)) as T;
      throw new AlpacaRequestError(404, undefined, `The market store does not serve ${path}`);
    },
    async trading<T>(
      method: string,
      path: string,
      request: { query?: Query; body?: unknown } = {},
    ): Promise<T> {
      if (method === 'GET' && path === '/v2/options/contracts')
        return (await contracts(request.query ?? {})) as T;
      throw new AlpacaRequestError(404, undefined, `The market store does not serve ${path}`);
    },
  };
}

const HOUR = 3_600_000;
/** The New York day a stored option bar's `t` belongs to. */
const optionDayOf = (series: OptionBarSeries, t: string) =>
  nyDate(new Date(Date.parse(t) + (series === 'option_1d' ? 12 * HOUR : 0)));

/** The app's options history interface (packages/backtest options-history.ts), structurally. */
export interface StoreOptionsHistory {
  contracts(q: {
    underlying: string;
    expirationGte: string;
    expirationLte: string;
    strikeGte?: number;
    strikeLte?: number;
  }): Promise<{ symbol: string; expiry: string; right: 'call' | 'put'; strike: number }[]>;
  bars(
    symbols: readonly string[],
    from: string,
    to: string,
  ): Promise<Map<string, { t: string; o: number; h: number; l: number; c: number; v: number }[]>>;
  openingVwap(
    symbols: readonly string[],
    from: string,
    to: string,
  ): Promise<Map<string, Map<string, number>>>;
  minuteBars(
    symbols: readonly string[],
    from: string,
    to: string,
  ): Promise<Map<string, OptionMinuteBar[]>>;
  quotes(
    symbols: readonly string[],
    from: string,
    to: string,
  ): Promise<Map<string, OptionSlotQuote[]>>;
}

/** One 1-minute option trade bar (N927), the shape @tm/backtest's OptionsHistory reads. */
export interface OptionMinuteBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  vw: number | null;
}

/** One recorded quote (N927) at a 5-minute slot. */
export interface OptionSlotQuote {
  slot: string;
  bid: number | null;
  ask: number | null;
  quoteAt: string | null;
}

/** New York day bounds of [from, to] as UTC instants (generous: a day either side, filtered after). */
const nyBounds = (from: string, to: string) => ({
  lo: `${addDays(from, -1)}T00:00:00Z`,
  hi: `${addDays(to, 2)}T00:00:00Z`,
});

/** N927: 1-minute option bars from `store.option_bar_1m_raw`, by symbol, New York days [from, to]. */
export async function optionMinuteBars(
  sql: Sql,
  symbols: readonly string[],
  from: string,
  to: string,
): Promise<Map<string, OptionMinuteBar[]>> {
  const out = new Map<string, OptionMinuteBar[]>();
  if (!symbols.length) return out;
  const { lo, hi } = nyBounds(from, to);
  const rows = await sql<
    {
      symbol: string;
      ts: Date;
      o: string;
      h: string;
      l: string;
      c: string;
      v: string;
      vw: string | null;
    }[]
  >`
    SELECT c.symbol, b.ts, b.o, b.h, b.l, b.c, b.v, b.vw
      FROM store.option_bar_1m_raw b JOIN store.option_contract c USING (contract_id)
     WHERE c.symbol IN ${sql(symbols as string[])} AND b.ts >= ${lo} AND b.ts < ${hi}
     ORDER BY c.symbol, b.ts`;
  for (const r of rows) {
    const day = nyDate(r.ts);
    if (day < from || day > to) continue;
    const list = out.get(r.symbol) ?? [];
    list.push({
      t: r.ts.toISOString(),
      o: Number(r.o),
      h: Number(r.h),
      l: Number(r.l),
      c: Number(r.c),
      v: Number(r.v),
      vw: r.vw === null ? null : Number(r.vw),
    });
    out.set(r.symbol, list);
  }
  return out;
}

/** N927: recorded option quotes from `store.option_quote_raw`, by symbol, New York days [from, to]. */
export async function optionSlotQuotes(
  sql: Sql,
  symbols: readonly string[],
  from: string,
  to: string,
): Promise<Map<string, OptionSlotQuote[]>> {
  const out = new Map<string, OptionSlotQuote[]>();
  if (!symbols.length) return out;
  const { lo, hi } = nyBounds(from, to);
  const rows = await sql<
    { symbol: string; slot: Date; bid: string | null; ask: string | null; quote_at: Date | null }[]
  >`
    SELECT c.symbol, q.slot, q.bid, q.ask, q.quote_at
      FROM store.option_quote_raw q JOIN store.option_contract c USING (contract_id)
     WHERE c.symbol IN ${sql(symbols as string[])} AND q.slot >= ${lo} AND q.slot < ${hi}
     ORDER BY c.symbol, q.slot`;
  for (const r of rows) {
    const day = nyDate(r.slot);
    if (day < from || day > to) continue;
    const list = out.get(r.symbol) ?? [];
    list.push({
      slot: r.slot.toISOString(),
      bid: r.bid === null ? null : Number(r.bid),
      ask: r.ask === null ? null : Number(r.ask),
      quoteAt: r.quote_at ? r.quote_at.toISOString() : null,
    });
    out.set(r.symbol, list);
  }
  return out;
}

/**
 * The options history Railway's back tests use (contracts, daily bars and the
 * first 30 minutes' VWAP, N664), built by the app's own @tm/alpaca functions
 * over the store, so filtering, symbol rules and VWAP reading are the same
 * code. The Studio's option-leg runs read it (N846).
 */
export function createStoreOptionsHistory(
  sql: Sql,
  options: Pick<StoreReadOptions, 'now'> = {},
): StoreOptionsHistory {
  const client = storeTransport(sql, {
    rounding: { priceDecimals: null, roundVolume: false },
    ...(options.now ? { now: options.now } : {}),
  }) as unknown as AlpacaClient;
  return {
    contracts: (q) => fetchOptionContracts(client, q),
    bars: (symbols, from, to) => fetchOptionBars(client, symbols, from, to),
    openingVwap: (symbols, from, to) =>
      fetchOptionOpeningVwap(client, symbols, from, to, (d) => regularSession(d)?.open),
    minuteBars: (symbols, from, to) => optionMinuteBars(sql, symbols, from, to),
    quotes: (symbols, from, to) => optionSlotQuotes(sql, symbols, from, to),
  };
}

/**
 * A HistoricalDataProvider over the store, the same as the worker's back-test
 * provider (patient, opening auctions on) but with no vendor behind it. The
 * Studio back-test runner reads bars through this.
 */
export function createStoreHistory(
  sql: Sql,
  options: StoreReadOptions & { openingAuctions?: boolean },
): HistoricalDataProvider {
  const transport = storeTransport(sql, options);
  // createAlpacaHistory only ever calls `data`; the store stands in for the client.
  return createAlpacaHistory(transport as unknown as AlpacaClient, {
    ...(options.now ? { now: options.now } : {}),
    openingAuctions: options.openingAuctions ?? true,
  });
}

/**
 * Daily bars for symbols over [from, to] on an adjustment, in exactly the
 * shape and rounding the app's HistoricalDataProvider gives back tests.
 */
export async function dailyBars(
  sql: Sql,
  symbols: readonly string[],
  from: string,
  to: string,
  adjustment: PriceAdjustment,
  options: StoreReadOptions & { openingAuctions?: boolean },
): Promise<Map<string, BarSeries | Error>> {
  const history = createStoreHistory(sql, options);
  const requests = symbols.map((symbol) => ({
    instrumentId: symbol,
    symbol,
    assetClass: 'stock',
    interval: '1d' as const,
    from,
    to,
    adjustment,
    session: 'regular' as const,
  }));
  const results = history.getBarsMany
    ? await history.getBarsMany(requests)
    : await Promise.all(requests.map((r) => history.getBars(r).catch((e: Error) => e)));
  return new Map(
    symbols.map((s, i) => [s, results[i] ?? new Error(`No answer for ${s}`)] as const),
  );
}
