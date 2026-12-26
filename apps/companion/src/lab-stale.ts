import {
  computeOwnFeatures,
  LAB_LIBRARY_VERSION,
  labColumns,
  rowDifferences,
  sameFeature,
  tolerancesText,
  type LabBarSeries,
} from '@tm/domain';
import type postgres from 'postgres';

/**
 * The one-time repair of Pattern Lab's stored features (N840, ADR 0205). Before N839 a history
 * downloaded again after a dividend kept its features, so some stored rows no longer match their
 * bars, and a stock that pays no further dividend would stay that way. This compares every stored
 * row with the row its bars give, and marks the stocks that differ; the lab pass then replaces
 * their features and ranks every day again (N839). It never writes a feature itself.
 */

const BAR = '1d';
/** The no look-ahead check's own tolerance (lab.ts). */
export const STALE_TOLERANCE = 1e-5;

export interface StaleStock {
  id: string;
  symbol: string;
  rows: number;
  /** Rows whose values differ from what the stored bars give. */
  differ: number;
  /** Rows dated on a day the stored bars don't have. */
  noBar: number;
  /** N884: rows with a value beyond T3's feature tolerance (the repair still takes every row that differs). */
  beyond?: number;
  first: string;
  last: string;
  /** Already marked, so the next lab pass replaces it. */
  marked: boolean;
}

export interface StaleReport {
  stocks: number;
  rows: number;
  stale: StaleStock[];
}

/** Compares every stored feature row with its bars, one stock at a time. Reads only. */
export async function staleFeatures(
  sql: postgres.Sql,
  load: (id: string) => Promise<LabBarSeries>,
  onStock?: (done: number, of: number) => void,
): Promise<StaleReport> {
  const own = labColumns().filter((c) => c.kind === 'own');
  const marks = await hasMark(sql);
  const stocks = await sql<{ id: string; symbol: string; marked: boolean }[]>`
    select s.instrument_id::text as id,
           coalesce(i.symbol, f.symbol, c.symbol, s.instrument_id::text) as symbol,
           ${marks ? sql`s.features_stale` : sql`false`} as marked
      from lab.bar_state s
      left join companion.instrument i on i.id = s.instrument_id
      left join lateral (select min(symbol) as symbol from lab.former_member
                          where instrument_id = s.instrument_id) f on true
      left join lab.context_symbol c on c.instrument_id = s.instrument_id
     where s.bar_size = ${BAR} and s.last_day is not null
     order by symbol, s.instrument_id`;
  const report: StaleReport = { stocks: 0, rows: 0, stale: [] };
  for (const [n, stock] of stocks.entries()) {
    const rows = await sql<{ day: string; v: (number | null)[] }[]>`
      select day::text, v from lab.feature
       where instrument_id = ${stock.id}::uuid and bar_size = ${BAR}
         and version = ${LAB_LIBRARY_VERSION}
       order by day`;
    onStock?.(n + 1, stocks.length);
    if (rows.length === 0) continue;
    const series = await load(stock.id);
    const values = computeOwnFeatures(series, own);
    const at = new Map(series.days.map((day, i) => [day, i]));
    const off: string[] = [];
    let noBar = 0;
    let beyond = 0;
    for (const row of rows) {
      const i = at.get(row.day);
      if (i === undefined) {
        noBar++;
        off.push(row.day);
      } else {
        const now = values.map((col) => col[i] as number);
        const v = row.v.map((x) => x ?? NaN);
        if (rowDifferences(v, now, STALE_TOLERANCE).length > 0) {
          off.push(row.day);
          if (v.some((x, k) => !sameFeature(x, now[k] ?? NaN))) beyond++;
        }
      }
    }
    report.stocks++;
    report.rows += rows.length;
    if (off.length > 0)
      report.stale.push({
        ...stock,
        rows: rows.length,
        differ: off.length - noBar,
        noBar,
        beyond,
        first: off[0] as string,
        last: off[off.length - 1] as string,
      });
  }
  return report;
}

/** Whether this store has N839's mark: a companion with N839 has run on it. */
export async function hasMark(sql: postgres.Sql): Promise<boolean> {
  const [row] = await sql`
    select 1 from information_schema.columns
     where table_schema = 'lab' and table_name = 'bar_state' and column_name = 'features_stale'`;
  return !!row;
}

/** Marks these stocks for the lab pass, all or none; returns how many were not marked yet. */
export async function markStale(
  sql: postgres.Sql,
  stale: readonly { id: string }[],
): Promise<number> {
  if (stale.length === 0) return 0;
  const marked = await sql`
    update lab.bar_state set features_stale = true
     where bar_size = ${BAR} and not features_stale
       and instrument_id = any(${stale.map((s) => s.id)}::uuid[])`;
  return marked.count;
}

/** How far a repair is: marked stocks still to be replaced, and whether the ranks followed. */
export async function repairProgress(
  sql: postgres.Sql,
): Promise<{ marked: number; ranked: boolean }> {
  const [m] = (await hasMark(sql))
    ? await sql<{ n: number }[]>`
        select count(*)::int as n from lab.bar_state where bar_size = ${BAR} and features_stale`
    : [{ n: 0 }];
  const [ranked] = await sql`
    select 1 from lab.rank_state where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION}`;
  return { marked: m?.n ?? 0, ranked: !!ranked };
}

/** Said after both commands. The companion holds discovery runs back meanwhile (N842). */
export function progressLine(p: { marked: number; ranked: boolean }): string {
  if (p.marked)
    return `Repair under way: ${p.marked} stocks still to be replaced, then every day is ranked again. A discovery run asked for now waits until then; run \`lab-features check\` to see when it is finished.`;
  if (!p.ranked)
    return 'Every day is still to be ranked again. A discovery run asked for now waits until then; run `lab-features check` to see when it is finished.';
  return 'No repair is under way: features and ranks are finished.';
}

export function staleLines(report: StaleReport): string[] {
  const n = (x: number) => x.toLocaleString('en-US');
  const differ = report.stale.reduce((a, s) => a + s.differ, 0);
  const noBar = report.stale.reduce((a, s) => a + s.noBar, 0);
  const beyond = report.stale.reduce((a, s) => a + (s.beyond ?? s.differ), 0);
  return [
    // N884: the check, as a gate, passes on T3's feature tolerance; a row without its bar stops.
    `${beyond + noBar === 0 ? 'PASSES' : 'STOPS'} on T3: ${n(beyond)} rows with a value beyond tolerance, ` +
      `${n(differ - beyond)} within, ${n(noBar)} without a bar; exact: ${differ + noBar === 0 ? 'yes' : 'no'}. ${tolerancesText('t3')}`,
    `${n(report.rows)} stored feature rows of ${n(report.stocks)} stocks compared with their bars.`,
    differ + noBar === 0
      ? 'All equal.'
      : `${n(differ)} rows of ${n(report.stale.length)} stocks differ` +
        (noBar ? `, and ${n(noBar)} rows have no bar on their day.` : '.'),
    ...report.stale.map(
      (s) =>
        `  ${s.symbol}: ${n(s.differ)} of ${n(s.rows)} rows, ${s.first} to ${s.last}` +
        (s.noBar ? `, ${n(s.noBar)} without a bar` : '') +
        (s.marked ? ' (marked already)' : ''),
    ),
  ];
}
