import type { LabSymbolBarsAnswer } from '@tm/db';
import { LAB_INTRADAY_SYMBOLS_MAX } from '@tm/db';
import { regularSession, tradingDays } from '@tm/domain';
import type postgres from 'postgres';
import type { CloudData } from './cloud-data';
import { LAB_FROM, LAB_LAKE_GROUPS } from './lab';
import { LAB_PRICE_SOURCES } from './lab-former';

/**
 * Members' pre-market and opening bars for the daily index outlook (spec
 * v1.3 §5, readings agreed 2026-12-18). For every trading day since 2016 the
 * ML host asks Alpaca's consolidated feed (through the cloud, with the
 * admin's key) for the S&P 500 and Nasdaq-100 members' 5-minute bars from
 * 04:00 to 09:35 New York time, by the ticker each traded under that day
 * (former members included), and keeps one summary row a member and day:
 *
 * - pre-market (bars starting before 09:05): last price, its time, the first
 *   trade's bar, volume, VWAP, high and low, number of bars;
 * - the 09:30 bar: its open (the member's first regular trade, near enough)
 *   and close, the price at 09:35 the open-to-close label is rebuilt from.
 *
 * Raw bars are not kept: the summaries are what the features and labels
 * read. Everything stays on this computer (ADR 0210).
 */

export const PREMARKET_FROM = '04:00';
/** The pre-open snapshot reads data up to 09:05 (spec §4). */
export const PREMARKET_CUTOFF = '09:05';
/** Through the first regular 5-minute bar: the open the oc label is rebuilt from (reading 1). */
export const PREMARKET_TO = '09:35';

export const LAB_PREMARKET_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS lab.premarket (
     day date NOT NULL,
     symbol text NOT NULL,
     ticker text NOT NULL,
     pre_bars integer NOT NULL,
     pre_first_t timestamptz,
     pre_last_t timestamptz,
     pre_last double precision,
     pre_high double precision,
     pre_low double precision,
     pre_volume double precision NOT NULL,
     pre_vwap double precision,
     open_0930 double precision,
     close_0935 double precision,
     volume_0930 double precision,
     PRIMARY KEY (day, symbol)
   )`,
  `CREATE TABLE IF NOT EXISTS lab.premarket_day (
     day date PRIMARY KEY,
     members integer NOT NULL,
     with_bars integer NOT NULL,
     fetched_at timestamptz NOT NULL DEFAULT now()
   )`,
];

/** One of Alpaca's minute bars as it delivers them. */
export interface IntradayBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  vw?: number;
}

export interface PremarketRow {
  day: string;
  symbol: string;
  ticker: string;
  preBars: number;
  preFirstT: string | null;
  preLastT: string | null;
  preLast: number | null;
  preHigh: number | null;
  preLow: number | null;
  preVolume: number;
  preVwap: number | null;
  open0930: number | null;
  close0935: number | null;
  volume0930: number | null;
}

/**
 * Tickers another company holds on the feed for part of a member's time in the
 * index (2026-12-18). The feed files a company's history under its ticker of
 * today, so "IR" before 2020-03-03 answers with Gardner Denver (listed
 * 2017-05-12, took the name and ticker then), while the S&P 500 member was
 * Ingersoll-Rand plc, today's Trane Technologies (TT). Hand-kept, like the
 * daily lake's IR split (ADR 0210); `otherCompany` catches the ones not listed.
 */
export const PREMARKET_REUSED_TICKERS: readonly {
  symbol: string;
  /** The first day the member's own symbol is read again. */
  until: string;
  ticker: string;
}[] = [
  { symbol: 'IR', until: '2020-03-03', ticker: 'TT' },
  // BB&T became Truist (TFC) on 2019-12-09; "BBT" on the feed is another company
  // (about 26% below BB&T's price, inside the one-day tolerance below).
  { symbol: 'BBT', until: '2019-12-09', ticker: 'TFC' },
];

/** Further than this from the day's own open, a 09:30 open is another company's (30%). */
export const PREMARKET_OPEN_TOLERANCE = 0.3;
/**
 * A member read under one ticker whose 09:30 open is further than this (3%) from
 * its own open on most of its days is another company throughout, even where
 * no single day breaks the 30% tolerance (BBT).
 */
export const PREMARKET_PAIR_TOLERANCE = 0.03;
/** The pair check needs this many days with both opens. */
export const PREMARKET_PAIR_MIN_DAYS = 20;

/**
 * The ticker the feed keeps a member's bars under on a day: a reused ticker's
 * rightful holder, else its price source's stretch, else its own symbol.
 */
export function tickerOn(symbol: string, day: string): string {
  const reused = PREMARKET_REUSED_TICKERS.find((r) => r.symbol === symbol && day < r.until);
  if (reused) return reused.ticker;
  const source = LAB_PRICE_SOURCES.find((p) => p.symbol === symbol);
  if (!source) return symbol;
  for (const s of source.segments) if (!s.until || day < s.until) return s.ticker;
  return symbol;
}

/**
 * One member's day from its bars. `cutoff` and `open` are UTC instants: bars
 * starting before `cutoff` (09:05) are pre-market; the bar starting at `open`
 * (09:30) is the first regular bar. Bars between are ignored.
 */
export function summarizeBars(
  day: string,
  symbol: string,
  ticker: string,
  bars: readonly IntradayBar[],
  cutoff: number,
  open: number,
): PremarketRow {
  const sorted = [...bars].sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
  const pre = sorted.filter((b) => Date.parse(b.t) < cutoff);
  const first = sorted.find((b) => Date.parse(b.t) === open);
  const volume = pre.reduce((s, b) => s + b.v, 0);
  const dollars = pre.reduce((s, b) => s + (b.vw ?? b.c) * b.v, 0);
  const last = pre.at(-1);
  return {
    day,
    symbol,
    ticker,
    preBars: pre.length,
    preFirstT: pre[0]?.t ?? null,
    preLastT: last?.t ?? null,
    preLast: last?.c ?? null,
    preHigh: pre.length ? Math.max(...pre.map((b) => b.h)) : null,
    preLow: pre.length ? Math.min(...pre.map((b) => b.l)) : null,
    preVolume: volume,
    preVwap: volume > 0 ? dollars / volume : null,
    open0930: first?.o ?? null,
    close0935: first?.c ?? null,
    volume0930: first?.v ?? null,
  };
}

/**
 * Is this row another company's? True when its 09:30 open is further than the
 * tolerance from the member's own open that day (the daily lake's bar, as
 * traded). The same day's open, never the prior close, so real overnight moves
 * stay (ABMD 2022-11-01, FRC March 2023). No 09:30 bar or no daily bar: not judged.
 */
export function otherCompany(row: PremarketRow, dayOpen: number | null | undefined): boolean {
  if (row.open0930 === null || !dayOpen || dayOpen <= 0) return false;
  return Math.abs(row.open0930 / dayOpen - 1) > PREMARKET_OPEN_TOLERANCE;
}

/** The row with its bars left out: the member had no usable bars that day. */
function emptied(row: PremarketRow): PremarketRow {
  return summarizeBars(row.day, row.symbol, row.ticker, [], 0, 0);
}

/** The members' own opens on a day as traded (the daily bar's open, adjustment undone). */
async function dayOpens(sql: postgres.Sql, day: string): Promise<Map<string, number>> {
  const rows = await sql<{ symbol: string; open: number }[]>`
    select m.symbol, max(b.open * b.close_raw / b.close)::float8 as open
      from lab.membership m
      join lab.bar b on b.instrument_id = m.instrument_id and b.bar_size = '1d'
                    and b.day = ${day}::date
     where m.group_id = any(${LAB_LAKE_GROUPS as string[]}::text[])
       and m.from_date <= ${day}::date and (m.to_date is null or m.to_date > ${day}::date)
       and b.close > 0 and b.close_raw is not null
     group by m.symbol`;
  return new Map(rows.map((r) => [r.symbol, r.open]));
}

/** The New York wall time on a day as a UTC instant (ms). */
function nyInstant(day: string, hhmm: string): number {
  const session = regularSession(day);
  if (!session) throw new Error(`${day} is not a trading day`);
  // The session's 09:30 open carries the day's offset; shift from it.
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return Date.parse(session.open) + ((h - 9) * 60 + (m - 30)) * 60_000;
}

/** S&P 500 and Nasdaq-100 members on a day (either index), with the ticker each traded under. */
export async function membersOn(
  sql: postgres.Sql,
  day: string,
): Promise<{ symbol: string; ticker: string }[]> {
  const rows = await sql<{ symbol: string }[]>`
    select distinct symbol from lab.membership
     where group_id = any(${LAB_LAKE_GROUPS as string[]}::text[])
       and from_date <= ${day}::date and (to_date is null or to_date > ${day}::date)
     order by symbol`;
  return rows.map((r) => ({ symbol: r.symbol, ticker: tickerOn(r.symbol, day) }));
}

export type AskBars = (request: {
  symbols: string[];
  start: string;
  end: string;
  adjustment: 'raw';
  timeframe: '5Min';
  from: string;
  to: string;
}) => Promise<LabSymbolBarsAnswer>;

/** One day's rows for these members, another company's bars left out (named in `dropped`). */
async function askDay(
  sql: postgres.Sql,
  ask: AskBars,
  day: string,
  members: readonly { symbol: string; ticker: string }[],
  cutoffAt: string = PREMARKET_CUTOFF,
): Promise<{ rows: PremarketRow[]; dropped: string[] }> {
  const cutoff = nyInstant(day, cutoffAt);
  const open = nyInstant(day, '09:30');
  const rows: PremarketRow[] = [];
  if (members.length === 0) return { rows, dropped: [] };
  for (let i = 0; i < members.length; i += LAB_INTRADAY_SYMBOLS_MAX) {
    const batch = members.slice(i, i + LAB_INTRADAY_SYMBOLS_MAX);
    const tickers = [...new Set(batch.map((m) => m.ticker))];
    const answer = await ask({
      symbols: tickers,
      start: day,
      end: day,
      adjustment: 'raw',
      timeframe: '5Min',
      from: PREMARKET_FROM,
      to: PREMARKET_TO,
    });
    for (const m of batch) {
      const bars = JSON.parse(answer.bars[m.ticker] ?? '[]') as IntradayBar[];
      rows.push(summarizeBars(day, m.symbol, m.ticker, bars, cutoff, open));
    }
  }
  const opens = await dayOpens(sql, day);
  const dropped: string[] = [];
  const kept = rows.map((r) => {
    if (!otherCompany(r, opens.get(r.symbol))) return r;
    dropped.push(
      `${r.symbol} as ${r.ticker} (09:30 open ${r.open0930}, the day's open ${opens.get(r.symbol)?.toFixed(2)})`,
    );
    return emptied(r);
  });
  return { rows: kept, dropped };
}

const storedRow = (r: PremarketRow) => ({
  day: r.day,
  symbol: r.symbol,
  ticker: r.ticker,
  pre_bars: r.preBars,
  pre_first_t: r.preFirstT,
  pre_last_t: r.preLastT,
  pre_last: r.preLast,
  pre_high: r.preHigh,
  pre_low: r.preLow,
  pre_volume: r.preVolume,
  pre_vwap: r.preVwap,
  open_0930: r.open0930,
  close_0935: r.close0935,
  volume_0930: r.volume0930,
});

/**
 * Fetches and stores one day; returns its counts and the rows left out as another company's.
 * `cutoff` moves the end of the pre-market summary (New York time) for a pre-open run that
 * starts late: it uses the bars up to its own time (owner, 2026-12-18). A later fetch of the
 * day with the usual 09:05 puts the stored rows back on the cut every other day has.
 */
export async function fetchPremarketDay(
  sql: postgres.Sql,
  ask: AskBars,
  day: string,
  cutoff: string = PREMARKET_CUTOFF,
): Promise<{ members: number; withBars: number; dropped: string[] }> {
  const { rows, dropped } = await askDay(sql, ask, day, await membersOn(sql, day), cutoff);
  const withBars = rows.filter((r) => r.preBars > 0).length;
  await sql.begin(async (tx) => {
    await tx`delete from lab.premarket where day = ${day}::date`;
    for (let i = 0; i < rows.length; i += 500)
      await tx`insert into lab.premarket ${tx(rows.slice(i, i + 500).map(storedRow))}`;
    await tx`
      insert into lab.premarket_day (day, members, with_bars)
      values (${day}::date, ${rows.length}, ${withBars})
      on conflict (day) do update set members = excluded.members, with_bars = excluded.with_bars,
        fetched_at = now()`;
  });
  return { members: rows.length, withBars, dropped };
}

export interface PremarketRepair {
  /** Rows fetched again because the member's ticker for the day changed. */
  refetched: number;
  /** Stored rows emptied as another company's, as `day symbol as ticker`. */
  emptied: string[];
  /**
   * Members whose rows under one ticker were all emptied because the 09:30 open
   * sat away from the member's own open on most days, as `symbol as ticker (days)`.
   */
  otherCompanies: string[];
}

/**
 * Puts stored days right after a ticker fix (2026-12-18): rows stored under a
 * ticker that is no longer the member's for that day are fetched again, then
 * every stored row is held against the day's own open and another company's
 * is emptied; last, a member whose opens under one ticker sit away from its own
 * on most days has all of those rows emptied. Idempotent.
 */
export async function repairPremarket(
  sql: postgres.Sql,
  cloud: Pick<CloudData, 'ask'>,
  options: { concurrency?: number; log?: (line: string) => void } = {},
): Promise<PremarketRepair> {
  for (const statement of LAB_PREMARKET_SCHEMA) await sql.unsafe(statement);
  const ask: AskBars = (request) => cloud.ask<LabSymbolBarsAnswer>('lab_symbol_bars', request);
  const symbols = [...new Set(PREMARKET_REUSED_TICKERS.map((r) => r.symbol))];
  const stale = (
    await sql<{ day: string; symbol: string; ticker: string }[]>`
      select day::text as day, symbol, ticker from lab.premarket
       where symbol = any(${symbols}::text[]) order by day`
  ).filter((r) => r.ticker !== tickerOn(r.symbol, r.day));
  const byDay = new Map<string, { symbol: string; ticker: string }[]>();
  for (const r of stale)
    byDay.set(r.day, [
      ...(byDay.get(r.day) ?? []),
      { symbol: r.symbol, ticker: tickerOn(r.symbol, r.day) },
    ]);
  const days = [...byDay.keys()];
  let next = 0;
  let refetched = 0;
  const worker = async () => {
    for (;;) {
      const day = days[next++];
      if (day === undefined) return;
      const { rows, dropped } = await askDay(sql, ask, day, byDay.get(day) ?? []);
      await sql.begin(async (tx) => {
        for (const r of rows) {
          await tx`delete from lab.premarket where day = ${day}::date and symbol = ${r.symbol}`;
          await tx`insert into lab.premarket ${tx([storedRow(r)])}`;
        }
        await tx`
          update lab.premarket_day d set with_bars = (
            select count(*) from lab.premarket p where p.day = d.day and p.pre_bars > 0)
           where d.day = ${day}::date`;
      });
      refetched += rows.length;
      for (const d of dropped) options.log?.(`${day}: left out ${d}`);
      if (refetched % 100 === 0) options.log?.(`fetched again ${refetched}/${stale.length} rows`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 8) }, worker));

  const emptiedRows = await sql<{ day: string; symbol: string; ticker: string }[]>`
    with own as (
      select p.day, p.symbol, max(b.open * b.close_raw / b.close) as open
        from lab.premarket p
        join lab.membership m
          on m.symbol = p.symbol and m.group_id = any(${LAB_LAKE_GROUPS as string[]}::text[])
         and m.from_date <= p.day and (m.to_date is null or m.to_date > p.day)
        join lab.bar b on b.instrument_id = m.instrument_id and b.bar_size = '1d' and b.day = p.day
       where p.open_0930 is not null and b.close > 0 and b.close_raw is not null
       group by p.day, p.symbol)
    update lab.premarket p
       set pre_bars = 0, pre_first_t = null, pre_last_t = null, pre_last = null, pre_high = null,
           pre_low = null, pre_volume = 0, pre_vwap = null, open_0930 = null, close_0935 = null,
           volume_0930 = null
      from own
     where own.day = p.day and own.symbol = p.symbol and own.open > 0
       and abs(p.open_0930 / own.open - 1) > ${PREMARKET_OPEN_TOLERANCE}
    returning p.day::text as day, p.symbol, p.ticker`;
  const pairs = await sql<{ symbol: string; ticker: string; days: number }[]>`
    with own as (
      select p.day, p.symbol, p.ticker, p.open_0930, max(b.open * b.close_raw / b.close) as open
        from lab.premarket p
        join lab.membership m
          on m.symbol = p.symbol and m.group_id = any(${LAB_LAKE_GROUPS as string[]}::text[])
         and m.from_date <= p.day and (m.to_date is null or m.to_date > p.day)
        join lab.bar b on b.instrument_id = m.instrument_id and b.bar_size = '1d' and b.day = p.day
       where p.open_0930 is not null and b.close > 0 and b.close_raw is not null
       group by p.day, p.symbol, p.ticker, p.open_0930)
    select symbol, ticker, count(*)::int as days
      from own where open > 0
     group by symbol, ticker
    having count(*) >= ${PREMARKET_PAIR_MIN_DAYS}
       and avg((abs(open_0930 / open - 1) > ${PREMARKET_PAIR_TOLERANCE})::int) > 0.5
     order by symbol, ticker`;
  const pairDays: string[] = [];
  for (const pair of pairs) {
    const rows = await sql<{ day: string }[]>`
      update lab.premarket
         set pre_bars = 0, pre_first_t = null, pre_last_t = null, pre_last = null, pre_high = null,
             pre_low = null, pre_volume = 0, pre_vwap = null, open_0930 = null, close_0935 = null,
             volume_0930 = null
       where symbol = ${pair.symbol} and ticker = ${pair.ticker}
         and (pre_bars > 0 or open_0930 is not null)
      returning day::text as day`;
    pairDays.push(...rows.map((r) => r.day));
  }
  const touched = [...new Set([...emptiedRows.map((r) => r.day), ...pairDays])];
  if (touched.length > 0)
    await sql`
      update lab.premarket_day d set with_bars = (
        select count(*) from lab.premarket p where p.day = d.day and p.pre_bars > 0)
       where d.day::text = any(${touched}::text[])`;
  return {
    refetched,
    emptied: emptiedRows.map((r) => `${r.day} ${r.symbol} as ${r.ticker}`).sort(),
    otherCompanies: pairs.map((p) => `${p.symbol} as ${p.ticker} (${p.days} days)`),
  };
}

/**
 * Fetches every trading day from `from` to `to` not yet stored (resumable),
 * `concurrency` days at a time. Returns how many days it stored.
 */
export async function fetchPremarket(
  sql: postgres.Sql,
  cloud: Pick<CloudData, 'ask'>,
  options: {
    from?: string;
    to: string;
    concurrency?: number;
    /** Only this many days a year, evenly spread (a quick coverage sample). */
    samplePerYear?: number;
    log?: (line: string) => void;
  },
): Promise<number> {
  for (const statement of LAB_PREMARKET_SCHEMA) await sql.unsafe(statement);
  const done = new Set(
    (await sql<{ day: string }[]>`select day::text as day from lab.premarket_day`).map(
      (r) => r.day,
    ),
  );
  const all = tradingDays(options.from ?? LAB_FROM, options.to);
  const days = (options.samplePerYear ? sampleDays(all, options.samplePerYear) : all).filter(
    (d) => !done.has(d),
  );
  const ask: AskBars = (request) => cloud.ask<LabSymbolBarsAnswer>('lab_symbol_bars', request);
  let next = 0;
  let stored = 0;
  const worker = async () => {
    for (;;) {
      const day = days[next++];
      if (day === undefined) return;
      const r = await fetchPremarketDay(sql, ask, day);
      stored += 1;
      for (const d of r.dropped) options.log?.(`${day}: left out ${d}`);
      options.log?.(
        `${day}: ${r.withBars}/${r.members} members traded before 09:05 (${stored}/${days.length})`,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 8) }, worker));
  return stored;
}

/** `perYear` days of each year, evenly spread over its trading days (always the same ones). */
export function sampleDays(days: readonly string[], perYear: number): string[] {
  const byYear = new Map<string, string[]>();
  for (const d of days) byYear.set(d.slice(0, 4), [...(byYear.get(d.slice(0, 4)) ?? []), d]);
  const out: string[] = [];
  for (const list of byYear.values()) {
    const n = Math.min(perYear, list.length);
    for (let i = 0; i < n; i += 1)
      out.push(list[Math.floor(((i + 0.5) * list.length) / n)] as string);
  }
  return out;
}

export interface CoverageYear {
  year: number;
  days: number;
  /** Median over days of the share of members with a pre-market trade by 09:05 (equal weight). */
  medianShare: number;
  minShare: number;
  /** Median share of members with a 09:30 bar (the rebuilt open's coverage). */
  medianOpenShare: number;
}

/**
 * Coverage by year, equal weight. Index-weight coverage needs the share
 * counts (next data step); until then this is the share of members.
 */
export async function premarketCoverage(sql: postgres.Sql): Promise<CoverageYear[]> {
  const rows = await sql<
    { year: number; days: number; median: number; min: number; open_median: number }[]
  >`
    with d as (
      select day, avg((pre_bars > 0)::int)::float8 as share,
             avg((close_0935 is not null)::int)::float8 as open_share
        from lab.premarket group by day)
    select extract(year from day)::int as year, count(*)::int as days,
           percentile_cont(0.5) within group (order by share) as median, min(share) as min,
           percentile_cont(0.5) within group (order by open_share) as open_median
      from d group by 1 order by 1`;
  return rows.map((r) => ({
    year: r.year,
    days: r.days,
    medianShare: r.median,
    minShare: r.min,
    medianOpenShare: r.open_median,
  }));
}
