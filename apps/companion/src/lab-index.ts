import {
  CBOE_HISTORY_URL,
  cboeHistoryPath,
  FRED_CSV_URL,
  fredSeriesQuery,
  parseCboeHistory,
  parseFredValues,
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
];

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

const fetchCsv: FetchText = async (url) => {
  const res = await fetch(url, {
    headers: { accept: 'text/csv,text/plain', 'user-agent': 'TradingMagician/1.0' },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.text();
};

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
  options: { only?: readonly string[]; fetchText?: FetchText; log?: (line: string) => void } = {},
): Promise<IndexSeriesResult[]> {
  for (const statement of LAB_INDEX_SCHEMA) await sql.unsafe(statement);
  const get = options.fetchText ?? fetchCsv;
  const wanted = LAB_INDEX_SERIES.filter((s) => !options.only || options.only.includes(s.series));
  const out: IndexSeriesResult[] = [];
  for (const s of wanted) {
    const result: IndexSeriesResult = {
      series: s.series,
      rows: 0,
      added: 0,
      changed: 0,
      last: null,
    };
    try {
      const { rows } = indexSeriesRows(s, await get(indexSeriesUrl(s)));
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
            on conflict (series, day) do update set value = excluded.value, changed_at = now()
              where lab.index_series.value is distinct from excluded.value
            returning day, value, (xmax = 0) as inserted
          )
          select put.inserted, put.day::text as day, coalesce(had.was, put.value) as was, put.value as now
            from put left join had on had.day = put.day`;
        for (const row of stored) {
          if (row.inserted) result.added += 1;
          else {
            result.changed += 1;
            options.log?.(
              `${s.series} ${row.day}: ${row.was} is now ${row.now} in the publisher's file`,
            );
          }
        }
      }
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
    }
    const [newest] = await sql<{ last: string | null }[]>`
      select max(day)::text as last from lab.index_series where series = ${s.series}`;
    result.last = newest?.last ?? null;
    out.push(result);
  }
  return out;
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
