import {
  addDays,
  isTradingDay,
  nextTradingDay,
  nyDate,
  regularSession,
  type MarketStorePriceCheck,
  type MarketStorePriceCount,
  type MarketStorePriceDifference,
  driftNote,
  oneSideWithin,
  priceGate,
  samePrice,
  sameVolume,
  tolerancesText,
  type PriceGate,
} from '@tm/domain';
import { adjustBars, rawToVendor, type Adjustment, type StoredBar, type VendorBar } from './adjust';
import type { Sql } from './db';
import { multipliers, type EventFactors } from './factors';
import { dayWindow, MINUTE_FROM, missingIntraday } from './intraday';
import { holderIndex, tickerOwners, withFormers } from './owners';
import { storeTransport, tickerEvents, type StoreReadOptions } from './read';
import type { ScopeInstrument } from './universe';
import type { IntradayVendor } from './vendor';

/**
 * Whether the store reproduces Alpaca's adjusted prices (N849). Alpaca's rounding rule
 * (`alpacaPrice`, N843) was measured, not published, so it is checked in two ways:
 *
 * 1. Daily, without a request: raw bars × the store's factors, rounded by the rule, against the
 *    adjusted daily bars Alpaca served and the store keeps (N823). Cheap enough for every stock.
 * 2. 5-minute: the bars a back test on the Studio reads (built from 1-minute bars, adjusted and
 *    rounded by the same code) against Alpaca's own adjusted 5Min bars, asked now.
 *
 * `compare --wide` runs both over the whole store and a fixed choice of stocks; the nightly update
 * runs the daily one on every stock (N875) and the other on a sample that moves. Since N884 (ADR
 * 0225) a figure passes within T1 of `@tm/domain`'s tolerances: a price within the larger of $0.01
 * and 0.1%, a volume within 1%, at most two days a year held by one side only; the check passes with
 * 99.99% of bars the same and no stock with more than five that are not (`gateOf`).
 * VWAP and trade counts are counted apart: no back test reads them. So are 5-minute bars outside
 * the regular session, which the app never uses. It reads; it writes nothing to the store.
 */

const ADJUSTMENTS = ['split', 'all'] as const;
type Adjusted = (typeof ADJUSTMENTS)[number];
const PRICES = ['o', 'h', 'l', 'c'] as const;

/** Stocks the wide 5-minute check asks for at least. */
export const WIDE_STOCKS = 60;
/** Of those, stocks with prices under $1 and from $1 to $10, as far as the store holds them. */
export const WIDE_BELOW_1 = 15;
export const WIDE_BELOW_10 = 20;
/** The nightly sample: stocks checked on 5-minute bars. The daily check takes every stock (N875). */
export const NIGHTLY_FIVE = 20;
/** Days after a split on which the nightly check always includes the stock. */
export const SPLIT_FOLLOW_DAYS = 7;
/** Differing figures listed one by one; more are only counted (a rule wrong for every bar). */
export const MISMATCHES_MAX = 500_000;

/** One bar that differs, or that only one side has (`bar`). */
export interface Mismatch {
  symbol: string;
  series: '1d' | '5m';
  adjustment: Adjusted;
  t: string;
  field: 'o' | 'h' | 'l' | 'c' | 'v' | 'bar';
  alpaca: number | null;
  store: number | null;
  /**
   * Why the difference is known and raises no alert (N865); absent for every other one. A figure
   * within T1's tolerance is `tolerance` (N884): the same, counted apart.
   */
  known?: 'tie' | 'accepted' | 'tolerance';
}

/**
 * Bars of Alpaca's that no factor explains, looked into one by one and accepted (N865): the nightly
 * check still counts them, and raises no alert for them.
 */
const ACCEPTED: readonly { symbol: string; day: string; why: string }[] = [
  {
    symbol: 'CCEP',
    day: '2017-04-06',
    why: 'Alpaca counts the dividend of 2017-04-07 twice, a day apart',
  },
];
/** How close to a half unit a price must lie, before rounding, for one unit more or less to be a tie. */
const TIE_UNITS = 0.05;

/** One unit apart, because the figure before rounding lies on a half as good as exactly. */
function isRoundingTie(alpaca: number, store: number, exact: number): boolean {
  const unit = exact >= 10 ? 0.01 : exact >= 1 ? 0.001 : 0.0001;
  const half = (alpaca + store) / 2;
  return (
    Math.abs(Math.abs(alpaca - store) / unit - 1) < 1e-6 &&
    Math.abs(exact - half) <= TIE_UNITS * unit
  );
}

/** Marks what is known among a stock's differing figures; `exact` holds its bars before rounding. */
function markKnown(list: Mismatch[], from: number, exact: ReadonlyMap<number, VendorBar>): void {
  for (const m of list.slice(from)) {
    if (ACCEPTED.some((a) => a.symbol === m.symbol && m.series === '1d' && m.t.startsWith(a.day)))
      m.known = 'accepted';
    else if (m.field !== 'v' && m.field !== 'bar' && m.alpaca !== null && m.store !== null) {
      const x = exact.get(Date.parse(m.t))?.[m.field];
      if (x !== undefined && isRoundingTie(m.alpaca, m.store, x)) m.known = 'tie';
    }
  }
}
const byTime = (bars: readonly VendorBar[]) => new Map(bars.map((b) => [Date.parse(b.t), b]));

/**
 * Marks figures within T1 (N884): a price or volume close enough, and the bars of a stock held by
 * one side only while at most two days a year are. Ties and accepted bars keep their own mark.
 */
export function markTolerance(list: Mismatch[], from = 0): void {
  const oneSide = new Map<string, Mismatch[]>();
  for (const m of list.slice(from)) {
    if (m.known) continue;
    if (m.field === 'bar') {
      const key = `${m.symbol}|${m.series}|${m.adjustment}`;
      oneSide.set(key, [...(oneSide.get(key) ?? []), m]);
    } else if (m.alpaca !== null && m.store !== null) {
      const same = m.field === 'v' ? sameVolume(m.alpaca, m.store) : samePrice(m.alpaca, m.store);
      if (same) m.known = 'tolerance';
    }
  }
  for (const bars of oneSide.values())
    if (oneSideWithin(bars.map((m) => nyDate(new Date(m.t)))))
      for (const m of bars) m.known = 'tolerance';
}

/** T1's pass rule over a check's bars: 99.99% the same, no stock with more than five that are not. */
export function gateOf(parts: readonly Pick<SeriesResult, 'bars' | 'mismatches'>[]): PriceGate {
  const off = new Map<string, number>();
  for (const p of parts)
    for (const [symbol, bars] of openBars(p)) off.set(symbol, (off.get(symbol) ?? 0) + bars);
  return priceGate(
    parts.reduce((a, p) => a + p.bars, 0),
    off,
  );
}

/** Figures within tolerance, counted by bar. */
export const withinBars = (mismatches: readonly Mismatch[]): number =>
  new Set(
    mismatches
      .filter((m) => m.known === 'tolerance')
      .map((m) => `${m.symbol}|${m.series}|${m.adjustment}|${m.t}`),
  ).size;

const barsOf = (mismatches: readonly Mismatch[], keep: (m: Mismatch) => boolean): number =>
  new Set(mismatches.filter(keep).map((m) => `${m.symbol}|${m.series}|${m.adjustment}|${m.t}`))
    .size;

/**
 * What the exact part of a T1 line says (N884): the known bars (ties and accepted), those within
 * tolerance beyond them, and whether every figure was equal.
 */
export function exactText(mismatches: readonly Mismatch[]): string {
  const known = barsOf(mismatches, (m) => m.known === 'tie' || m.known === 'accepted');
  const within = withinBars(mismatches);
  return `${known} known bars (ties and accepted), ${within} more within tolerance; exact: ${mismatches.length ? 'no' : 'yes'}.`;
}

/** A stock with a bar that differs (N855): every one of them, however many figures differ. */
export interface StockOff {
  symbol: string;
  series: '1d' | '5m';
  /** Bars compared on both adjustments, and those that differ in a price, or only one side has. */
  bars: number;
  priceBars: number;
  /** Bars whose volume alone differs. */
  volumeBars: number;
  /** The largest price difference as a part of Alpaca's price: 0.32 is 32% off. */
  worst: number;
  /** Where that is; the first differing bar where no price differs. */
  at: string;
  adjustment: Adjusted;
  /** The first and the last bar that differs. */
  first: string;
  last: string;
}

/** What one series' check found, over every stock given to it. */
export interface SeriesResult {
  /** Stocks with at least one bar compared. */
  stocks: number;
  /** Bars compared, and those equal in every price and in volume. */
  bars: number;
  reproduced: number;
  /** Of the bars compared, those an adjustment changes: only they test the rule. */
  adjusted: { bars: number; reproduced: number };
  /** By Alpaca's own closing price of the bar, which decides the decimals. */
  tiers: Record<Tier, { stocks: number; bars: number; reproduced: number }>;
  /** Bars equal in prices and volume whose VWAP or trade count differs (no back test reads them). */
  otherFigures: number;
  /** 5-minute bars outside the regular session (the app never uses them). */
  outsideSession: { bars: number; reproduced: number };
  /** Stocks the store holds no bars for to compare. */
  notHeld: string[];
  mismatches: Mismatch[];
  /** Every stock that differs, the largest price difference first. */
  off: StockOff[];
  /** Differing figures beyond `MISMATCHES_MAX`, which are counted and not listed. */
  unlisted: number;
  requests: number;
}

export type Tier = 'from10' | 'from1' | 'below1';
const tierOf = (price: number): Tier => (price >= 10 ? 'from10' : price >= 1 ? 'from1' : 'below1');

/** Collects one series' figures. */
class Tally {
  private readonly stocks = new Map<string, number>();
  private readonly off = new Map<string, StockOff>();
  private readonly tierStocks: Record<Tier, Set<string>> = {
    from10: new Set(),
    from1: new Set(),
    below1: new Set(),
  };
  readonly result: SeriesResult = {
    stocks: 0,
    bars: 0,
    reproduced: 0,
    adjusted: { bars: 0, reproduced: 0 },
    tiers: {
      from10: { stocks: 0, bars: 0, reproduced: 0 },
      from1: { stocks: 0, bars: 0, reproduced: 0 },
      below1: { stocks: 0, bars: 0, reproduced: 0 },
    },
    otherFigures: 0,
    outsideSession: { bars: 0, reproduced: 0 },
    notHeld: [],
    mismatches: [],
    off: [],
    unlisted: 0,
    requests: 0,
  };

  constructor(private readonly series: '1d' | '5m') {}

  /** One stock's bars on one adjustment: every bar of either side. */
  add(
    symbol: string,
    adjustment: Adjusted,
    alpaca: readonly VendorBar[],
    store: readonly VendorBar[],
    changed: (t: string) => boolean,
    inSession: (t: string) => boolean = () => true,
  ): void {
    const r = this.result;
    const mine = new Map(store.map((b) => [Date.parse(b.t), b]));
    const theirs = new Map(alpaca.map((b) => [Date.parse(b.t), b]));
    for (const at of [...new Set([...theirs.keys(), ...mine.keys()])].sort((a, b) => a - b)) {
      const a = theirs.get(at);
      const s = mine.get(at);
      const bar = (a ?? s) as VendorBar;
      const found = differences(a, s);
      if (!inSession(bar.t)) {
        r.outsideSession.bars += 1;
        if (!found.length) r.outsideSession.reproduced += 1;
        continue;
      }
      const tier = tierOf(bar.c);
      this.stocks.set(symbol, (this.stocks.get(symbol) ?? 0) + 1);
      this.tierStocks[tier].add(symbol);
      const counts = [r, r.tiers[tier], ...(changed(bar.t) ? [r.adjusted] : [])];
      for (const c of counts) c.bars += 1;
      if (!found.length) {
        for (const c of counts) c.reproduced += 1;
        if (a?.vw !== s?.vw || a?.n !== s?.n) r.otherFigures += 1;
      }
      if (found.length) this.note(symbol, adjustment, bar.t, found);
      for (const f of found)
        if (r.mismatches.length < MISMATCHES_MAX)
          r.mismatches.push({ symbol, series: this.series, adjustment, t: bar.t, ...f });
        else r.unlisted += 1;
    }
  }

  private note(
    symbol: string,
    adjustment: Adjusted,
    t: string,
    found: ReturnType<typeof differences>,
  ): void {
    const o = this.off.get(symbol) ?? {
      symbol,
      series: this.series,
      bars: 0,
      priceBars: 0,
      volumeBars: 0,
      worst: 0,
      at: t,
      adjustment,
      first: t,
      last: t,
    };
    this.off.set(symbol, o);
    if (Date.parse(t) < Date.parse(o.first)) o.first = t;
    if (Date.parse(t) > Date.parse(o.last)) o.last = t;
    if (found.every((f) => f.field === 'v')) o.volumeBars += 1;
    else o.priceBars += 1;
    for (const { field, alpaca, store } of found) {
      if (field === 'v' || field === 'bar' || !alpaca || store === null) continue;
      const by = Math.abs(store - alpaca) / alpaca;
      if (by > o.worst) Object.assign(o, { worst: by, at: t, adjustment });
    }
  }

  done(): SeriesResult {
    this.result.stocks = this.stocks.size;
    this.result.off = [...this.off.values()]
      .map((o) => ({ ...o, bars: this.stocks.get(o.symbol) ?? 0 }))
      .sort((a, b) => b.worst - a.worst || (a.symbol < b.symbol ? -1 : 1));
    for (const t of ['from10', 'from1', 'below1'] as const)
      this.result.tiers[t].stocks = this.tierStocks[t].size;
    return this.result;
  }
}

function differences(
  a: VendorBar | undefined,
  s: VendorBar | undefined,
): Pick<Mismatch, 'field' | 'alpaca' | 'store'>[] {
  if (!a || !s) return [{ field: 'bar', alpaca: a?.c ?? null, store: s?.c ?? null }];
  return [...PRICES, 'v' as const]
    .filter((f) => a[f] !== s[f])
    .map((field) => ({ field, alpaca: a[field], store: s[field] }));
}

/** Stocks read from the store at once in the daily check. */
const DAILY_BATCH = 20;

/** The daily check (no request): raw × factors by the rule, against Alpaca's bars as served. */
export async function checkDaily(
  sql: Sql,
  instruments: readonly ScopeInstrument[],
  asOf: string,
  /** Factors by instrument to use instead of the stored ones (`--refit`). */
  factors?: ReadonlyMap<number, readonly EventFactors[]>,
): Promise<SeriesResult> {
  const tally = new Tally('1d');
  for (let at = 0; at < instruments.length; at += DAILY_BATCH) {
    const batch = instruments.slice(at, at + DAILY_BATCH);
    const ids = batch.map((i) => i.instrumentId);
    const owners = await tickerOwners(sql, ids);
    const holderOf = holderIndex(owners, ids);
    const events = factors
      ? new Map(
          ids.map((id) => [id, withFormers(owners, [id]).flatMap((x) => factors.get(x) ?? [])]),
        )
      : await tickerEvents(sql, owners, ids);
    const rows = await sql<(StoredBar & { id: string; adjustment: Adjustment })[]>`
      SELECT instrument_id AS id, 'raw' AS adjustment, day::text AS day, t, o::text AS o,
             h::text AS h, l::text AS l, c::text AS c, v::text AS v, n::text AS n, vw::text AS vw
        FROM store.bar_1d_raw WHERE instrument_id IN ${sql([...holderOf.keys()])}
      UNION ALL
      SELECT instrument_id, adjustment, day::text, t, o::text, h::text, l::text, c::text, v::text,
             n::text, vw::text
        FROM store.bar_1d_adj WHERE instrument_id IN ${sql([...holderOf.keys()])}
      ORDER BY day`;
    const held = new Map<string, StoredBar[]>();
    for (const r of rows) {
      const key = `${holderOf.get(Number(r.id))}|${r.adjustment}`;
      const list = held.get(key);
      if (list) list.push(r);
      else held.set(key, [r]);
    }
    for (const i of batch) {
      const raw = held.get(`${i.instrumentId}|raw`) ?? [];
      const own = events.get(i.instrumentId) ?? [];
      const changed = changedDays(raw, own, asOf);
      let compared = false;
      for (const adjustment of ADJUSTMENTS) {
        const served = held.get(`${i.instrumentId}|${adjustment}`);
        if (!raw.length || !served) continue;
        compared = true;
        const dayOf = new Map(raw.map((b) => [b.t, b.day]));
        const seen = tally.result.mismatches.length;
        tally.add(
          i.symbol,
          adjustment,
          served.map(rawToVendor),
          adjustBars(raw, own, adjustment, asOf, {
            priceDecimals: null,
            roundVolume: true,
            asAlpaca: true,
          }),
          (t) => changed[adjustment].has(dayOf.get(t) ?? ''),
        );
        if (tally.result.mismatches.length > seen) {
          markKnown(
            tally.result.mismatches,
            seen,
            byTime(
              adjustBars(raw, own, adjustment, asOf, { priceDecimals: null, roundVolume: true }),
            ),
          );
          markTolerance(tally.result.mismatches, seen);
        }
      }
      if (!compared) tally.result.notHeld.push(i.symbol);
    }
  }
  return tally.done();
}

/** The stocks with a difference that is not known, and on how many bars. */
export function openBars(r: Pick<SeriesResult, 'mismatches'>): Map<string, number> {
  const seen = new Map<string, Set<string>>();
  for (const m of r.mismatches) {
    if (m.known) continue;
    const bars = seen.get(m.symbol) ?? new Set();
    seen.set(m.symbol, bars.add(`${m.t}|${m.adjustment}`));
  }
  return new Map([...seen].map(([symbol, bars]) => [symbol, bars.size]));
}

/** A stock that new factors would take further from Alpaca's bars than the ones it has. */
export interface MadeWorse extends ScopeInstrument {
  /** Bars that differ with the factors it has, and with the new ones. */
  before: number;
  after: number;
}

/** Stocks per check, so no list of differing figures reaches `MISMATCHES_MAX`. */
const GUARD_BATCH = 10;

/**
 * The stocks whose daily bars would differ from Alpaca's on more days with `factors` than with the
 * stored ones (N875). `factors` holds every owner's of these stocks' tickers. It writes nothing.
 */
export async function madeWorse(
  sql: Sql,
  stocks: readonly ScopeInstrument[],
  asOf: string,
  factors: ReadonlyMap<number, readonly EventFactors[]>,
): Promise<MadeWorse[]> {
  const out: MadeWorse[] = [];
  for (let at = 0; at < stocks.length; at += GUARD_BATCH) {
    const batch = stocks.slice(at, at + GUARD_BATCH);
    const after = openBars(await checkDaily(sql, batch, asOf, factors));
    const off = batch.filter((s) => after.has(s.symbol));
    if (!off.length) continue;
    const before = openBars(await checkDaily(sql, off, asOf));
    for (const s of off) {
      const counts = { before: before.get(s.symbol) ?? 0, after: after.get(s.symbol) ?? 0 };
      if (counts.after > counts.before) out.push({ ...s, ...counts });
    }
  }
  return out;
}

/** The days whose bars an adjustment changes. */
function changedDays(
  bars: readonly Pick<StoredBar, 'day'>[],
  events: Parameters<typeof multipliers>[1],
  asOf: string,
): Record<Adjusted, Set<string>> {
  const days = bars.map((b) => b.day);
  const out = { split: new Set<string>(), all: new Set<string>() };
  multipliers(days, events, asOf).forEach((m, k) => {
    const day = days[k] as string;
    if (!m.split.eq(1)) out.split.add(day);
    if (!m.all.eq(1)) out.all.add(day);
  });
  return out;
}

/** A stock and the New York days its 5-minute bars are compared on. */
export interface FiveMinuteSample extends ScopeInstrument {
  from: string;
  to: string;
  why: string;
}

const nyDayOf = (t: string) => nyDate(new Date(t));

/** Whether a 5-minute bar is one the app reads: started in its day's regular session. */
export function inRegularSession(t: string): boolean {
  const session = regularSession(nyDayOf(t));
  const at = Date.parse(t);
  return !!session && at >= Date.parse(session.open) && at < Date.parse(session.close);
}

/** The 5-minute check: what a back test on the Studio reads against Alpaca's own answer. */
export async function checkFiveMinute(
  sql: Sql,
  vendor: IntradayVendor,
  samples: readonly FiveMinuteSample[],
  options: StoreReadOptions,
  asOf: string,
): Promise<SeriesResult> {
  const tally = new Tally('5m');
  const store = storeTransport(sql, options);
  const unrounded = storeTransport(sql, { ...options, unrounded: true });
  const series = (options.fiveMinute ?? 'aggregate') === 'stored' ? 'bar_5m' : 'bar_1m';
  for (const s of samples) {
    if ((await missingIntraday(sql, series, [s.instrumentId], s.from, s.to)).length) {
      tally.result.notHeld.push(s.symbol);
      continue;
    }
    const { start, end } = dayWindow(s.from, s.to);
    const events = await tickerEvents(sql, await tickerOwners(sql, [s.instrumentId]), [
      s.instrumentId,
    ]);
    const days = daysBetween(s.from, s.to).map((day) => ({ day }));
    const changed = changedDays(days, events.get(s.instrumentId) ?? [], asOf);
    for (const adjustment of ADJUSTMENTS) {
      const alpaca: VendorBar[] = [];
      const got = await vendor.intradayBars(
        [s.symbol],
        '5Min',
        start,
        end,
        async (page) => {
          alpaca.push(...(page.get(s.symbol) ?? []));
        },
        adjustment,
      );
      tally.result.requests += got.requests;
      const read = async (from: typeof store) => {
        const bars: VendorBar[] = [];
        let token: string | undefined;
        do {
          const page = await from.data<{
            bars: Record<string, VendorBar[]>;
            next_page_token: string | null;
          }>('/v2/stocks/bars', {
            symbols: s.symbol,
            timeframe: '5Min',
            start,
            end,
            adjustment,
            limit: 10_000,
            page_token: token,
          });
          bars.push(...(page.bars[s.symbol] ?? []));
          token = page.next_page_token ?? undefined;
        } while (token);
        return bars;
      };
      const mine = await read(store);
      const seen = tally.result.mismatches.length;
      tally.add(
        s.symbol,
        adjustment,
        alpaca,
        mine,
        (t) => changed[adjustment].has(nyDayOf(t)),
        inRegularSession,
      );
      if (tally.result.mismatches.length > seen) {
        markKnown(tally.result.mismatches, seen, byTime(await read(unrounded)));
        markTolerance(tally.result.mismatches, seen);
      }
    }
  }
  return tally.done();
}

function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------------------------------------------------------------------------
// Which stocks

export interface SplitEvent extends ScopeInstrument {
  exDate: string;
}

/** Splits (stock dividends too) with an ex-date in [from, to], of the stocks in scope. */
export async function splitsBetween(sql: Sql, from: string, to: string): Promise<SplitEvent[]> {
  const rows = await sql<{ id: string; symbol: string; ex: string }[]>`
    SELECT h.instrument_id AS id, h.symbol, f.ex_date::text AS ex
      FROM store.factor f
      JOIN store.factor_set s
        ON s.instrument_id = f.instrument_id AND s.set_no = f.set_no AND s.is_current
      JOIN store.instrument i ON i.instrument_id = f.instrument_id
      JOIN store.instrument h ON h.instrument_id = coalesce(i.ticker_of, i.instrument_id)
     WHERE f.split_ratio <> 1 AND f.status <> 'pending' AND h.in_scope
       AND f.ex_date BETWEEN ${from} AND ${to}
     ORDER BY h.symbol, f.ex_date`;
  return rows.map((r) => ({ instrumentId: Number(r.id), symbol: r.symbol, exDate: r.ex }));
}

/** The day `sessions` trading days before `day`. */
function back(day: string, sessions: number): string {
  let d = day;
  for (let left = sessions; left > 0;) {
    d = addDays(d, -1);
    if (isTradingDay(d)) left -= 1;
  }
  return d;
}

/** Three sessions before a split and the first two on it, no later than `to`. */
function aroundSplit(e: SplitEvent, to: string): FiveMinuteSample {
  const after = nextTradingDay(e.exDate);
  return {
    instrumentId: e.instrumentId,
    symbol: e.symbol,
    from: back(e.exDate, 3),
    to: after < to ? after : to,
    why: `split on ${e.exDate}`,
  };
}

/** The newest day each stock closed in [low, high), before its last event where there is one. */
async function daysPriced(
  sql: Sql,
  range: { from: string; to: string; asOf: string },
  low: number,
  high: number,
): Promise<{ id: number; day: string }[]> {
  const rows = await sql<{ id: string; day: string; before: boolean | null }[]>`
    SELECT DISTINCT ON (b.instrument_id) b.instrument_id AS id, b.day::text AS day,
           b.day < e.ex AS before
      FROM store.bar_1d_adj b
      JOIN store.instrument i ON i.instrument_id = b.instrument_id
      LEFT JOIN (
        SELECT f.instrument_id, max(f.ex_date) AS ex FROM store.factor f
          JOIN store.factor_set s
            ON s.instrument_id = f.instrument_id AND s.set_no = f.set_no AND s.is_current
         WHERE f.status <> 'pending' AND f.ex_date <= ${range.asOf}
         GROUP BY f.instrument_id
      ) e ON e.instrument_id = b.instrument_id
     WHERE i.in_scope AND i.ticker_of IS NULL AND b.adjustment = 'split'
       AND b.c >= ${low} AND b.c < ${high} AND b.day BETWEEN ${range.from} AND ${range.to}
     ORDER BY b.instrument_id, (b.day < e.ex) DESC NULLS LAST, b.day DESC`;
  // Bars an event changes test the rule; the others only that nothing is changed.
  return rows
    .map((r) => ({ id: Number(r.id), day: r.day, before: r.before === true }))
    .sort((a, b) => Number(b.before) - Number(a.before) || spread(a.id) - spread(b.id));
}

/** A fixed order that has nothing to do with the alphabet or the listing date. */
const spread = (id: number) => Math.imul(id, 2_654_435_761) >>> 0;

/**
 * The stocks of the wide 5-minute check: every split since `since`, then stocks priced under $1,
 * from $1 to $10 and from $10, until there are `WIDE_STOCKS`.
 */
export async function wideSample(
  sql: Sql,
  instruments: readonly ScopeInstrument[],
  range: { since: string; minuteFrom: string; to: string; asOf: string },
): Promise<FiveMinuteSample[]> {
  const symbolOf = new Map(instruments.map((i) => [i.instrumentId, i.symbol]));
  const out = (await splitsBetween(sql, range.since, range.to)).map((e) =>
    aroundSplit(e, range.to),
  );
  const chosen = () => new Set(out.map((s) => s.instrumentId));
  const priced = async (low: number, high: number, max: number, why: string) => {
    const have = chosen();
    const days = await daysPriced(
      sql,
      { from: range.minuteFrom, to: range.to, asOf: range.asOf },
      low,
      high,
    );
    for (const d of days.filter((x) => !have.has(x.id) && symbolOf.has(x.id)).slice(0, max))
      out.push({
        instrumentId: d.id,
        symbol: symbolOf.get(d.id) as string,
        from: d.day,
        to: d.day,
        why,
      });
  };
  await priced(0, 1, WIDE_BELOW_1, 'priced under $1');
  await priced(1, 10, WIDE_BELOW_10, 'priced from $1 to $10');
  await priced(10, 1e12, Math.max(0, WIDE_STOCKS - chosen().size), 'priced from $10');
  return out;
}

export interface WideReport {
  asOf: string;
  /** Splits since this day are all in the 5-minute check. */
  splitsSince: string;
  splits: number;
  daily: SeriesResult;
  /** Null when only the stored bars were compared (`--offline`). */
  fiveMinute: SeriesResult | null;
  samples: FiveMinuteSample[];
}

/** `compare --wide`: every stock on daily bars, `wideSample` on 5-minute bars. */
export async function runWide(
  sql: Sql,
  vendor: IntradayVendor | null,
  instruments: readonly ScopeInstrument[],
  input: {
    asOf: string;
    to: string;
    minuteFrom?: string;
    read: StoreReadOptions;
    factors?: ReadonlyMap<number, readonly EventFactors[]>;
  },
  log: (line: string) => void = () => {},
): Promise<WideReport> {
  const splitsSince = `${Number(input.asOf.slice(0, 4)) - 2}${input.asOf.slice(4)}`;
  const daily = await checkDaily(sql, instruments, input.asOf, input.factors);
  log(seriesText('Daily bars', daily));
  const samples = vendor
    ? await wideSample(sql, instruments, {
        since: splitsSince,
        minuteFrom: input.minuteFrom ?? MINUTE_FROM,
        to: input.to,
        asOf: input.asOf,
      })
    : [];
  const fiveMinute = vendor
    ? await checkFiveMinute(sql, vendor, samples, input.read, input.asOf)
    : null;
  if (fiveMinute) log(seriesText('5-minute bars', fiveMinute));
  return {
    asOf: input.asOf,
    splitsSince,
    splits: (await splitsBetween(sql, splitsSince, input.to)).length,
    daily,
    fiveMinute,
    samples,
  };
}

const n = (x: number) => x.toLocaleString('en-US');

/** One series' figures in a line or two. */
export function seriesText(label: string, r: SeriesResult): string {
  const tier = (t: Tier, name: string) =>
    `${name} ${n(r.tiers[t].reproduced)}/${n(r.tiers[t].bars)} (${n(r.tiers[t].stocks)} stocks)`;
  return (
    `${label}: ${n(r.reproduced)}/${n(r.bars)} reproduced over ${n(r.stocks)} stocks; ` +
    `of the bars an adjustment changes ${n(r.adjusted.reproduced)}/${n(r.adjusted.bars)}; ` +
    `${tier('from10', 'from $10')}, ${tier('from1', '$1 to $10')}, ${tier('below1', 'under $1')}` +
    (r.otherFigures ? `; ${n(r.otherFigures)} more differ in VWAP or trade count only` : '') +
    (r.outsideSession.bars
      ? `; outside the session ${n(r.outsideSession.reproduced)}/${n(r.outsideSession.bars)}`
      : '') +
    (r.notHeld.length ? `; not held: ${r.notHeld.join(', ')}` : '') +
    '.'
  );
}

/** How many stocks are off by how much: a missing factor shows here, rounding does not. */
export function offText(label: string, off: readonly StockOff[]): string {
  const over = (part: number) => off.filter((o) => o.worst > part).length;
  return (
    `${label}: ${n(off.length)} stocks differ. A price is off by more than 1% in ${n(over(0.01))}, ` +
    `by more than 0.1% in ${n(over(0.001))}, by less in ${n(over(0) - over(0.001))}; ` +
    `in ${n(off.filter((o) => o.worst === 0).length)} no price differs, only volume or a missing bar.`
  );
}

/** Every stock that differs as CSV lines, a heading first. */
export function offCsv(off: readonly StockOff[]): string {
  const line = (o: StockOff) =>
    [
      o.symbol,
      o.series,
      o.bars,
      o.priceBars,
      o.volumeBars,
      (o.worst * 100).toFixed(4),
      o.at,
      o.adjustment,
      o.first,
      o.last,
    ].join(',');
  return `${['symbol,series,bars,price_bars,volume_bars,worst_percent,worst_at,adjustment,first,last', ...off.map(line)].join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// The nightly sample

/** Tonight's part of a list that is gone through in turn, `size` a night. */
export function tonights<T>(list: readonly T[], size: number, night: number): T[] {
  if (list.length <= size) return [...list];
  const first = (night * size) % list.length;
  return Array.from({ length: size }, (_, k) => list[(first + k) % list.length] as T);
}

/** What a night's check found and what the next one asks again. */
export interface NightlyResult {
  check: MarketStorePriceCheck;
  mismatches: Mismatch[];
  /** The 5-minute windows that differed: asked again every night until they match. */
  again: { symbol: string; from: string; to: string }[];
}

/**
 * The nightly check: every stock on daily bars (N875) and the next `NIGHTLY_FIVE` on
 * one 5-minute session each, a different one every time round. Always with them: every stock with a
 * split in the last week, and whatever differed at the last check, so the app's alert ends only
 * when that very stock matches again. A tie, and what `ACCEPTED` names, is counted apart: no factor
 * changes it, so an alert for it would never end (N865).
 */
export async function nightlyPriceCheck(
  sql: Sql,
  vendor: IntradayVendor | null,
  instruments: readonly ScopeInstrument[],
  input: {
    now: Date;
    asOf: string;
    to: string;
    minuteFrom?: string;
    read: StoreReadOptions;
    previous: Pick<NightlyResult, 'check' | 'again'> | null;
    /** Bars within tolerance on the nights before, oldest first, for the drift note (N884). */
    withinBefore?: readonly number[];
    /** The daily part where it was just made; worked out here when absent (N929). */
    daily?: SeriesResult;
  },
): Promise<NightlyResult> {
  const night = Math.floor(Date.parse(input.asOf) / 86_400_000);
  const order = [...instruments].sort(
    (a, b) => spread(a.instrumentId) - spread(b.instrumentId) || a.instrumentId - b.instrumentId,
  );
  const bySymbol = new Map(instruments.map((i) => [i.symbol, i]));
  const splits = await splitsBetween(sql, addDays(input.to, -SPLIT_FOLLOW_DAYS), input.to);
  const before = input.previous?.check.differences ?? [];
  const held = (symbols: readonly string[]) =>
    symbols.flatMap((s) => bySymbol.get(s) ?? []) as ScopeInstrument[];

  const daily = input.daily ?? (await checkDaily(sql, instruments, input.asOf));
  let five: SeriesResult | null = null;
  let failed: string | null = null;
  let samples: FiveMinuteSample[] = [];
  const again = input.previous?.again ?? [];
  if (vendor) {
    try {
      samples = [
        ...splits.map((e) => aroundSplit(e, input.to)),
        ...again.flatMap((a) =>
          held([a.symbol]).map((i) => ({ ...i, from: a.from, to: a.to, why: 'differed before' })),
        ),
        ...(await sessionsFor(sql, tonights(order, NIGHTLY_FIVE, night), {
          from: input.minuteFrom ?? MINUTE_FROM,
          to: input.to,
          night,
        })),
      ];
      five = await checkFiveMinute(sql, vendor, samples, input.read, input.asOf);
    } catch (e) {
      failed = `5-minute bars: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300);
    }
  }
  const mismatches = [...daily.mismatches, ...(five?.mismatches ?? [])];
  // T1 (N884): a check that passes raises nothing; what lies beyond a figure's tolerance but within
  // the pass rule (no stock over five bars, 99.99% the same) is counted as allowed and logged.
  const gate = gateOf([daily, ...(five ? [five] : [])]);
  const beyond = mismatches.filter((m) => !m.known);
  const open = gate.passed ? [] : beyond;
  const known = mismatches.filter((m) => m.known);
  const within = withinBars(mismatches);
  const off = new Set(five?.mismatches.filter((m) => !m.known).map((m) => m.symbol));
  const wrong = five
    ? samples.filter((s) => off.has(s.symbol)).map(({ symbol, from, to }) => ({ symbol, from, to }))
    : // Not asked tonight: what differed before still counts as differing.
      again;
  // Not asked tonight: what differed beyond tolerance before still counts.
  const kept = five ? [] : before.filter((d) => d.series === '5m');
  const causes = readjustedFor(open, daily, await comingEvents(sql, open, input.asOf));
  const differences = [...summarise(open, causes), ...kept];
  return {
    check: {
      checkedAt: input.now.toISOString(),
      daily: countOf(daily),
      fiveMinute: five && countOf(five),
      differing: differences.reduce((a, d) => a + d.bars, 0),
      differences,
      known: {
        ties: summarise(known.filter((m) => m.known === 'tie')).reduce((a, d) => a + d.bars, 0),
        accepted: ACCEPTED.filter((a) =>
          known.some(
            (m) => m.known === 'accepted' && m.symbol === a.symbol && m.t.startsWith(a.day),
          ),
        ).map((a) => ({ symbol: a.symbol, day: a.day, why: a.why })),
        tolerance: {
          within,
          allowed: gate.passed ? summarise(beyond).reduce((a, d) => a + d.bars, 0) : 0,
          passed: gate.passed,
          line: `${gate.line} ${exactText(mismatches)}`.slice(0, 400),
          rule: tolerancesText('t1').slice(0, 400),
          drift: driftNote(within, input.withinBefore ?? [])?.slice(0, 300) ?? null,
        },
      },
      failed,
    },
    mismatches,
    again: wrong,
  };
}

const countOf = (r: SeriesResult): MarketStorePriceCount => ({
  stocks: r.stocks,
  bars: r.bars,
  reproduced: r.reproduced,
  adjustedBars: r.adjusted.bars,
});

/** An event the store holds and does not count yet, with what it will multiply earlier prices by. */
export interface ComingEvent {
  symbol: string;
  day: string;
  event: string;
  factor: number;
}

/** How far ahead of the store's day Alpaca may have counted an event: a long weekend. */
const AHEAD_DAYS = 4;
/** How close the step between the two sides must be to the event's factor. */
const SAME_STEP = 0.0003;
/** The part of a stock's daily bars that must be off for its whole history to be. */
const WHOLE_HISTORY = 0.95;

/** The events with an ex-date just after `asOf`, of the stocks that differ. */
async function comingEvents(
  sql: Sql,
  open: readonly Mismatch[],
  asOf: string,
): Promise<ComingEvent[]> {
  const symbols = [...new Set(open.map((m) => m.symbol))];
  if (!symbols.length) return [];
  const rows = await sql<{ symbol: string; day: string; factor: string; spun: boolean }[]>`
    SELECT i.symbol, f.ex_date::text AS day,
           (f.dividend_factor * f.spinoff_factor)::text AS factor, f.spinoff_factor <> 1 AS spun
      FROM store.factor f
      JOIN store.factor_set s
        ON s.instrument_id = f.instrument_id AND s.set_no = f.set_no AND s.is_current
      JOIN store.instrument i ON i.instrument_id = f.instrument_id
     WHERE i.symbol IN ${sql(symbols)} AND i.in_scope AND i.ticker_of IS NULL
       AND f.status = 'pending' AND f.split_ratio = 1
       AND f.ex_date > ${asOf}::date AND f.ex_date <= ${addDays(asOf, AHEAD_DAYS)}::date
     ORDER BY f.ex_date`;
  return rows.map((r) => ({
    symbol: r.symbol,
    day: r.day,
    event: r.spun ? 'spin-off' : 'dividend',
    factor: Number(r.factor),
  }));
}

/**
 * The stocks that differ only because Alpaca re-adjusted their whole history for an event the store
 * counts from its ex-date (N929): one even step, equal to the event's own factor, on every daily bar
 * and nothing else off. A stock with a second fault keeps no cause, so it is never explained away.
 */
export function readjustedFor(
  open: readonly Mismatch[],
  daily: Pick<SeriesResult, 'off'>,
  events: readonly ComingEvent[],
): Map<string, NonNullable<MarketStorePriceDifference['cause']>> {
  const out = new Map<string, NonNullable<MarketStorePriceDifference['cause']>>();
  for (const e of events) {
    const mine = open.filter((m) => m.symbol === e.symbol);
    const priced = mine.filter((m) => m.field !== 'v' && m.field !== 'bar');
    if (!priced.length || priced.length !== mine.length) continue;
    const even = priced.every(
      (m) =>
        m.adjustment === 'all' &&
        nyDate(new Date(m.t)) < e.day &&
        m.alpaca !== null &&
        m.store !== null &&
        samePrice(m.alpaca, m.store * e.factor),
    );
    const sum = (side: 'alpaca' | 'store') => priced.reduce((a, m) => a + (m[side] ?? 0), 0);
    const step = sum('alpaca') / sum('store') / e.factor;
    // Both adjustments are counted in a stock's bars; only the one with dividends can be off here.
    const bars = (daily.off.find((o) => o.symbol === e.symbol)?.bars ?? 0) / 2;
    const off = new Set(priced.filter((m) => m.series === '1d').map((m) => m.t)).size;
    if (even && Math.abs(step - 1) <= SAME_STEP && bars > 0 && off >= WHOLE_HISTORY * bars)
      out.set(e.symbol, { kind: 'readjusted', event: e.event, day: e.day });
  }
  return out;
}

/** Mismatches as the app gets them: one line per stock, series and adjustment, without prices. */
export function summarise(
  mismatches: readonly Mismatch[],
  causes: ReadonlyMap<string, NonNullable<MarketStorePriceDifference['cause']>> = new Map(),
): MarketStorePriceDifference[] {
  const by = new Map<string, MarketStorePriceDifference & { seen: Set<string> }>();
  for (const m of mismatches) {
    const key = `${m.symbol}|${m.series}|${m.adjustment}`;
    const d = by.get(key);
    const cause = causes.get(m.symbol);
    if (!d)
      by.set(key, {
        symbol: m.symbol.slice(0, 40),
        series: m.series,
        adjustment: m.adjustment,
        bars: 1,
        first: m.t,
        ...(cause ? { cause } : {}),
        seen: new Set([m.t]),
      });
    else if (!d.seen.has(m.t)) {
      d.seen.add(m.t);
      d.bars += 1;
      if (Date.parse(m.t) < Date.parse(d.first)) d.first = m.t;
    }
  }
  return [...by.values()].map(({ seen: _, ...d }) => d);
}

/** One session each: a day the stock traded, another one each time its turn comes. */
async function sessionsFor(
  sql: Sql,
  instruments: readonly ScopeInstrument[],
  range: { from: string; to: string; night: number },
): Promise<FiveMinuteSample[]> {
  const out: FiveMinuteSample[] = [];
  for (const i of instruments) {
    const [row] = await sql<{ day: string }[]>`
      WITH days AS (
        SELECT day, row_number() OVER (ORDER BY day) - 1 AS k, count(*) OVER () AS total
          FROM store.bar_1d_raw
         WHERE instrument_id = ${i.instrumentId} AND day BETWEEN ${range.from} AND ${range.to}
      )
      SELECT day::text AS day FROM days WHERE k = ${spread(i.instrumentId ^ range.night)} % total`;
    if (row) out.push({ ...i, from: row.day, to: row.day, why: 'tonight’s turn' });
  }
  return out;
}

/** One differing figure in words: for the store's own log and terminal, never sent to the app. */
export const mismatchText = (m: Mismatch): string =>
  `${m.symbol} ${m.series} ${m.adjustment} ${m.t} ${m.field}: ` +
  `Alpaca ${m.alpaca ?? 'none'}, store ${m.store ?? 'none'}${m.known ? ` (known: ${m.known})` : ''}`;

/** Every differing figure as CSV lines, a heading first. */
export function mismatchCsv(mismatches: readonly Mismatch[]): string {
  const line = (m: Mismatch) =>
    [
      m.symbol,
      m.series,
      m.adjustment,
      m.t,
      m.field,
      m.alpaca ?? '',
      m.store ?? '',
      m.known ?? '',
    ].join(',');
  return `${['symbol,series,adjustment,time,figure,alpaca,store,known', ...mismatches.map(line)].join('\n')}\n`;
}
