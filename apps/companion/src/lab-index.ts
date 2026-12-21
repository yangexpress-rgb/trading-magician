import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CBOE_HISTORY_URL,
  cboeHistoryPath,
  FRED_CSV_URL,
  fredSeriesQuery,
  nyDate,
  parseCboeHistory,
  parseFredValues,
  regularSession,
} from '@tm/domain';
import type postgres from 'postgres';

/**
 * Daily index-level series for the index outlook (docs/ml/ml_index_outlook_spec_v1.md
 * §3, §5, readings 1, 5 and 11): the official SPX and NDX closes the labels are
 * made of, the volatility indexes and the two FRED spreads. None of them is in
 * the lake (the app's VIX bars arrive a day late), so this computer reads the
 * publishers' free files itself: Cboe's daily history CSVs and FRED's CSV
 * download. Closes only; Cboe's chart file is not used (owner, 2026-12-18).
 *
 * `first_seen` is when this computer first held a day's value: the live jobs
 * may use a value only from then on. A later file that gives another value for
 * a stored day replaces `value` and is logged; `first_value` keeps what was
 * first seen, so a frozen day can be replayed.
 *
 * The publishers post a session's row hours after its close (Cboe's SPX and
 * VIX files around 21:15 New York, FRED's Nasdaq-100 near midnight), too late
 * for the 16:30 snapshot. So after the close the session's SPX, NDX and VIX
 * closes are first taken from the app's index quotes (`fetchIndexQuoteCloses`,
 * reading 29, N795) and held with source `quote`; the publisher's row replaces
 * the value and the source when it arrives, and `first_value` keeps the quote.
 */

export const LAB_INDEX_SCHEMA = [
  `CREATE SCHEMA IF NOT EXISTS lab`,
  `CREATE TABLE IF NOT EXISTS lab.index_series (
     series text NOT NULL,
     day date NOT NULL,
     value double precision NOT NULL,
     first_value double precision NOT NULL,
     source text NOT NULL,
     first_seen timestamptz NOT NULL DEFAULT now(),
     changed_at timestamptz,
     PRIMARY KEY (series, day)
   )`,
];

export interface IndexSeries {
  /** The key the outlook code reads the series by. */
  series: string;
  source: 'cboe' | 'fred';
  /** The publisher's name for it: Cboe's file symbol or FRED's series id. */
  id: string;
  label: string;
}

export const LAB_INDEX_SERIES: readonly IndexSeries[] = [
  { series: 'spx', source: 'cboe', id: 'SPX', label: 'S&P 500 close' },
  { series: 'ndx', source: 'fred', id: 'NASDAQ100', label: 'Nasdaq-100 close' },
  { series: 'vix', source: 'cboe', id: 'VIX', label: 'VIX close' },
  { series: 'vix9d', source: 'cboe', id: 'VIX9D', label: 'VIX9D close' },
  { series: 'vix3m', source: 'cboe', id: 'VIX3M', label: 'VIX3M close' },
  { series: 'vvix', source: 'cboe', id: 'VVIX', label: 'VVIX close' },
  { series: 'vxn', source: 'cboe', id: 'VXN', label: 'VXN close' },
  { series: 'vxn_fred', source: 'fred', id: 'VXNCLS', label: 'VXN close (FRED, from 2001)' },
  { series: 'baa10y', source: 'fred', id: 'BAA10Y', label: 'Baa yield minus 10-year Treasury' },
  { series: 't10y2y', source: 'fred', id: 'T10Y2Y', label: '10-year minus 2-year Treasury' },
  // outlook-model 4 (reading 52): pre-open only until the arrival log shows it in hand at 21:30.
  { series: 'skew', source: 'cboe', id: 'SKEW', label: 'Cboe SKEW close' },
];

/**
 * FRED's official data service (owner, 2026-12-19, after the plain CSV download refused 8 of 12
 * reads a minute apart): with the owner's free key, saved on this computer only
 * (`lab-index fred-key`), the four FRED series are read from it. The key travels in the request
 * address, so no error, log line or stored result ever carries the address: errors name the host
 * only, and any message is cleaned of the key. Without a key the plain read stays.
 */
export const FRED_API_URL = 'https://api.stlouisfed.org/fred/series/observations';
/** FRED's keys are 32 lowercase letters and digits. */
export const FRED_API_KEY_PATTERN = /^[a-z0-9]{32}$/;

export const fredApiUrl = (id: string, key: string) =>
  `${FRED_API_URL}?series_id=${encodeURIComponent(id)}&api_key=${encodeURIComponent(key)}&file_type=json`;

/**
 * The service's observations as the CSV download's file: the same columns, so the same parser
 * (`parseFredValues`) reads both and a "." (no value) is left out the same way.
 */
export function fredApiCsv(id: string, json: string): string {
  const body = JSON.parse(json) as { observations?: { date?: unknown; value?: unknown }[] };
  if (!Array.isArray(body.observations)) throw new Error('FRED answered without observations');
  return [
    `observation_date,${id}`,
    ...body.observations.map((o) => `${String(o.date ?? '')},${String(o.value ?? '')}`),
  ].join('\n');
}

/** A message with the key taken out (a network error can quote the address). */
const withoutKey = (message: string, key: string | undefined) =>
  key ? message.split(key).join('[key]') : message;

export const indexSeriesUrl = (s: IndexSeries) =>
  s.source === 'cboe'
    ? `${CBOE_HISTORY_URL}${cboeHistoryPath(s.id)}`
    : `${FRED_CSV_URL}${fredSeriesQuery(s.id)}`;

/** A publisher's file as dated values, oldest first. */
export function indexSeriesRows(
  s: IndexSeries,
  csv: string,
): { rows: { day: string; value: number }[]; skipped: number } {
  if (s.source === 'cboe') {
    const { days, skipped } = parseCboeHistory(csv);
    return { rows: days.map((d) => ({ day: d.date, value: Number(d.close) })), skipped };
  }
  const { days, skipped } = parseFredValues(csv);
  return { rows: days.map((d) => ({ day: d.date, value: Number(d.value) })), skipped };
}

export type FetchText = (url: string) => Promise<string>;

/** A publisher's answer other than 200, with its status. */
export class PublisherStatusError extends Error {
  constructor(
    readonly host: string,
    readonly status: number,
  ) {
    super(`${host} answered ${status}`);
  }
}

const fetchCsv: FetchText = async (url) => {
  const res = await fetch(url, {
    headers: { accept: 'text/csv,text/plain', 'user-agent': 'TradingMagician/1.0' },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new PublisherStatusError(new URL(url).host, res.status);
  return res.text();
};

/**
 * FRED's files are read a few seconds apart, and a 403 is tried once more after a pause, still
 * with plain requests (owner, 2026-12-19: FRED refused one to two files per run at the weekend's
 * dry runs). Every refusal is logged with the series and the time.
 */
export const FRED_SPACING_MS = 3_000;
export const FRED_RETRY_AFTER_MS = 15_000;
const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface IndexSeriesResult {
  series: string;
  /** Days in the publisher's file. */
  rows: number;
  /** Days this computer had not held. */
  added: number;
  /** Stored days whose value the file now gives differently. */
  changed: number;
  /** The newest day held after the fetch. */
  last: string | null;
  error?: string;
}

/**
 * Reads every series' file and stores the days not yet held. One publisher
 * failing does not stop the others: its line carries the error and the days
 * already held stay.
 */
export async function fetchIndexSeries(
  sql: postgres.Sql,
  options: {
    only?: readonly string[];
    fetchText?: FetchText;
    log?: (line: string) => void;
    /** The waits between FRED reads; with a `fetchText` of their own (tests) and none, no waits. */
    sleep?: (ms: number) => Promise<void>;
    /** The owner's FRED key (`lab-index fred-key`): the four FRED series from the official service. */
    fredKey?: string;
  } = {},
): Promise<IndexSeriesResult[]> {
  for (const statement of LAB_INDEX_SCHEMA) await sql.unsafe(statement);
  const get = options.fetchText ?? fetchCsv;
  const sleep = options.sleep ?? (options.fetchText ? async () => {} : realSleep);
  const wanted = LAB_INDEX_SERIES.filter((s) => !options.only || options.only.includes(s.series));
  const out: IndexSeriesResult[] = [];
  let fredRead = false;
  const key = options.fredKey;
  const fred = async (s: (typeof LAB_INDEX_SERIES)[number]): Promise<string> => {
    if (!key) return get(indexSeriesUrl(s));
    try {
      return fredApiCsv(s.id, await get(fredApiUrl(s.id, key)));
    } catch (error) {
      if (error instanceof PublisherStatusError) throw error;
      throw new Error(withoutKey(error instanceof Error ? error.message : String(error), key));
    }
  };
  const read = async (s: (typeof LAB_INDEX_SERIES)[number]): Promise<string> => {
    if (s.source !== 'fred') return get(indexSeriesUrl(s));
    if (fredRead) await sleep(FRED_SPACING_MS);
    fredRead = true;
    try {
      return await fred(s);
    } catch (error) {
      if (!(error instanceof PublisherStatusError) || error.status !== 403) throw error;
      options.log?.(
        `FRED refused ${s.id} (${s.series}) at ${new Date().toISOString()} with 403; trying once more in ${FRED_RETRY_AFTER_MS / 1000} s`,
      );
      await sleep(FRED_RETRY_AFTER_MS);
      try {
        return await fred(s);
      } catch (again) {
        if (again instanceof PublisherStatusError)
          options.log?.(
            `FRED refused ${s.id} (${s.series}) again at ${new Date().toISOString()} with ${again.status}`,
          );
        throw again;
      }
    }
  };
  for (const s of wanted) {
    const result: IndexSeriesResult = {
      series: s.series,
      rows: 0,
      added: 0,
      changed: 0,
      last: null,
    };
    try {
      const { rows } = indexSeriesRows(s, await read(s));
      result.rows = rows.length;
      for (let i = 0; i < rows.length; i += 5_000) {
        const part = rows.slice(i, i + 5_000);
        const stored = await sql<{ inserted: boolean; day: string; was: number; now: number }[]>`
          with incoming as (
            select d::date as day, v::double precision as value
              from unnest(${part.map((r) => r.day)}::text[], ${part.map((r) => String(r.value))}::text[]) as t(d, v)
          ), had as (
            select i.day, s.value as was
              from incoming i join lab.index_series s on s.series = ${s.series} and s.day = i.day
          ), put as (
            insert into lab.index_series (series, day, value, first_value, source)
            select ${s.series}, day, value, value, ${s.source} from incoming
            on conflict (series, day) do update set
              value = excluded.value,
              source = excluded.source,
              changed_at = case when lab.index_series.value is distinct from excluded.value
                                then now() else lab.index_series.changed_at end
              where lab.index_series.value is distinct from excluded.value
                 or lab.index_series.source is distinct from excluded.source
            returning day, value, (xmax = 0) as inserted
          )
          select put.inserted, put.day::text as day, coalesce(had.was, put.value) as was, put.value as now
            from put left join had on had.day = put.day`;
        for (const row of stored) {
          if (row.inserted) result.added += 1;
          else if (row.was !== row.now) {
            // A quote's close confirmed by the file changes the source alone and is not counted.
            result.changed += 1;
            options.log?.(
              `${s.series} ${row.day}: ${row.was} is now ${row.now} in the publisher's file`,
            );
          }
        }
      }
    } catch (error) {
      result.error = withoutKey(error instanceof Error ? error.message : String(error), key);
    }
    const [newest] = await sql<{ last: string | null }[]>`
      select max(day)::text as last from lab.index_series where series = ${s.series}`;
    result.last = newest?.last ?? null;
    out.push(result);
  }
  return out;
}

/** The app's quote symbols and the series their closes are held under. */
export const LAB_QUOTE_SERIES: Readonly<Record<string, string>> = {
  SPX: 'spx',
  NDX: 'ndx',
  VIX: 'vix',
};

/**
 * When a quote counts as a session's close (reading 29). Cboe's quotes run 15
 * minutes late and the VIX trades to 15 minutes after the stock close, so a
 * read is final only from 31 minutes after the close; the VIX trades again in
 * the evening, so a read later than four hours after the close, or a value
 * struck more than 75 minutes after it, is not taken.
 */
export const QUOTE_CLOSE_RULE = {
  readFromMin: 31,
  readToMin: 240,
  struckFromMin: -5,
  struckToMin: 75,
} as const;

export interface IndexQuoteRead {
  symbol: string;
  last: number | null;
  prevClose: number | null;
  lastTradeAt: string | null;
  error: string | null;
}

export interface IndexQuotesRead {
  fetchedAt: string;
  quotes: IndexQuoteRead[];
}

/** The app's Alpaca coverage check (outlook-model 4), as the `alpaca_probe` request answers it. */
export interface AlpacaCheckRead {
  ranAt: string;
  steps: {
    name: string;
    path: string;
    query: Record<string, string>;
    status: number | 'error';
    message?: string;
    summary?: Record<string, unknown>;
  }[];
}

/**
 * Keeps the check's answer on this computer, beside the outlook's files
 * (`lab/ml/outlook/alpaca-check/<ranAt>.json`), for the data check note.
 */
export async function writeAlpacaCheck(home: string, answer: AlpacaCheckRead): Promise<string> {
  const dir = join(home, 'lab', 'ml', 'outlook', 'alpaca-check');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${answer.ranAt.replace(/[:.]/g, '-')}.json`);
  await writeFile(file, JSON.stringify(answer, null, 1));
  return file;
}

/** Whether one quote is the close of the session `fetchedAt` falls on, and if not, why. */
export function quoteClose(
  quote: IndexQuoteRead,
  fetchedAt: string,
): { day: string; value: number } | { reason: string } {
  const day = nyDate(new Date(fetchedAt));
  const session = regularSession(day);
  if (!session) return { reason: `${day} is not a trading day` };
  if (quote.error || quote.last === null || !quote.lastTradeAt)
    return { reason: quote.error ?? 'no value in the quote' };
  const close = Date.parse(session.close);
  const readMin = (Date.parse(fetchedAt) - close) / 60_000;
  const rule = QUOTE_CLOSE_RULE;
  if (readMin < rule.readFromMin)
    return { reason: `read ${Math.floor(readMin)} minutes after the close, too early to be final` };
  if (readMin > rule.readToMin)
    return { reason: `read ${Math.floor(readMin)} minutes after the close, too late` };
  const struckMin = (Date.parse(quote.lastTradeAt) - close) / 60_000;
  if (!(struckMin >= rule.struckFromMin && struckMin <= rule.struckToMin))
    return { reason: `its value was struck at ${quote.lastTradeAt}, not at the close` };
  if (!(quote.last > 0)) return { reason: 'its value is not positive' };
  return { day, value: quote.last };
}

export interface IndexQuoteCloseResult {
  series: string;
  day: string | null;
  value: number | null;
  /** stored: held from now on; held: a value was already there; else the reason it was not taken. */
  status: 'stored' | 'held' | 'not_taken';
  reason?: string;
  lastTradeAt: string | null;
}

/**
 * Asks the app for its index quotes and holds those that are the finished
 * session's closes (reading 29). Never replaces a value already held: the
 * publisher's row, once there, stands.
 */
export async function fetchIndexQuoteCloses(
  sql: postgres.Sql,
  ask: () => Promise<IndexQuotesRead>,
  options: { log?: (line: string) => void } = {},
): Promise<IndexQuoteCloseResult[]> {
  for (const statement of LAB_INDEX_SCHEMA) await sql.unsafe(statement);
  const read = await ask();
  const out: IndexQuoteCloseResult[] = [];
  for (const quote of read.quotes) {
    const series = LAB_QUOTE_SERIES[quote.symbol];
    if (!series) continue;
    const taken = quoteClose(quote, read.fetchedAt);
    if ('reason' in taken) {
      out.push({
        series,
        day: null,
        value: null,
        status: 'not_taken',
        reason: taken.reason,
        lastTradeAt: quote.lastTradeAt,
      });
      continue;
    }
    const put = await sql`
      insert into lab.index_series (series, day, value, first_value, source)
      values (${series}, ${taken.day}::date, ${taken.value}, ${taken.value}, 'quote')
      on conflict (series, day) do nothing returning day`;
    if (put.length)
      options.log?.(
        `${series} ${taken.day}: close ${taken.value} taken from the app's quote (struck ${quote.lastTradeAt})`,
      );
    out.push({
      series,
      day: taken.day,
      value: taken.value,
      status: put.length ? 'stored' : 'held',
      lastTradeAt: quote.lastTradeAt,
    });
  }
  return out;
}

/** The series among `names` with no value for `day` yet. */
export async function indexSeriesMissing(
  sql: postgres.Sql,
  day: string,
  names: readonly string[],
): Promise<string[]> {
  for (const statement of LAB_INDEX_SCHEMA) await sql.unsafe(statement);
  const held = await sql<{ series: string }[]>`
    select series from lab.index_series where day = ${day}::date and series = any(${[...names]})`;
  const have = new Set(held.map((r) => r.series));
  return names.filter((n) => !have.has(n));
}

/** What is held: per series the first and newest day and the day count. */
export async function indexSeriesStatus(
  sql: postgres.Sql,
): Promise<{ series: string; first: string; last: string; days: number; lastSeen: string }[]> {
  for (const statement of LAB_INDEX_SCHEMA) await sql.unsafe(statement);
  return sql<{ series: string; first: string; last: string; days: number; lastSeen: string }[]>`
    select series, min(day)::text as first, max(day)::text as last, count(*)::int as days,
           to_char(max(first_seen) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "lastSeen"
      from lab.index_series group by series order by series`;
}
