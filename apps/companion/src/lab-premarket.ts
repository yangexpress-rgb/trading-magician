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

/** The ticker a member traded under on a day: its price source's stretch, else its own symbol. */
export function tickerOn(symbol: string, day: string): string {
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

/** Fetches and stores one day; returns its counts. */
export async function fetchPremarketDay(
  sql: postgres.Sql,
  ask: AskBars,
  day: string,
): Promise<{ members: number; withBars: number }> {
  const members = await membersOn(sql, day);
  const cutoff = nyInstant(day, PREMARKET_CUTOFF);
  const open = nyInstant(day, '09:30');
  const rows: PremarketRow[] = [];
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
  const withBars = rows.filter((r) => r.preBars > 0).length;
  await sql.begin(async (tx) => {
    await tx`delete from lab.premarket where day = ${day}::date`;
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500).map((r) => ({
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
      }));
      await tx`insert into lab.premarket ${tx(chunk)}`;
    }
    await tx`
      insert into lab.premarket_day (day, members, with_bars)
      values (${day}::date, ${rows.length}, ${withBars})
      on conflict (day) do update set members = excluded.members, with_bars = excluded.with_bars,
        fetched_at = now()`;
  });
  return { members: rows.length, withBars };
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
