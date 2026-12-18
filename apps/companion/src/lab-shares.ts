import type { FundamentalObservation } from '@tm/domain';
import type postgres from 'postgres';
import type { CloudData } from './cloud-data';
import { LAB_FROM, LAB_LAKE_GROUPS } from './lab';

/**
 * Members' share counts as filed, for the index outlook's member rebuild
 * (spec v1.3 §5, reading 3 agreed 2026-12-18). Through the cloud's company
 * feed (SEC EDGAR), each member's cover-page share count (all classes added
 * up; the balance sheet's when the cover page has none) is kept one row a
 * filing, with the filing's acceptance time: the first instant the count may
 * be used. Later restatements never replace a filed count.
 *
 * EDGAR finds companies by today's ticker, so a former member whose ticker
 * changed or was dropped comes back without counts; `lab-shares coverage`
 * lists them, with the member-days and weight they miss.
 */

export const LAB_SHARES_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS lab.share_count (
     instrument_id uuid NOT NULL,
     symbol text NOT NULL,
     accession text NOT NULL,
     form text NOT NULL,
     period_end date NOT NULL,
     available_from timestamptz NOT NULL,
     shares double precision NOT NULL,
     PRIMARY KEY (instrument_id, accession)
   )`,
  `CREATE TABLE IF NOT EXISTS lab.share_fetch (
     instrument_id uuid PRIMARY KEY,
     symbol text NOT NULL,
     counts integer NOT NULL,
     fetched_at timestamptz NOT NULL DEFAULT now()
   )`,
];

export interface ShareRow {
  instrumentId: string;
  symbol: string;
  accession: string;
  form: string;
  periodEnd: string;
  availableFrom: string;
  shares: number;
}

/** The share counts among a company's point-in-time observations. */
export function shareRows(
  instrumentId: string,
  symbol: string,
  observations: readonly FundamentalObservation[],
): ShareRow[] {
  const seen = new Set<string>();
  const out: ShareRow[] = [];
  for (const o of observations) {
    if (o.field !== 'shares') continue;
    const shares = Number(o.value);
    if (!Number.isFinite(shares) || shares <= 0 || seen.has(o.accession)) continue;
    seen.add(o.accession);
    out.push({
      instrumentId,
      symbol,
      accession: o.accession,
      form: o.form,
      periodEnd: o.periodEnd,
      availableFrom: o.availableFrom,
      shares,
    });
  }
  return out;
}

/** Every priced member of either index since the lake's first day: its id and latest symbol. */
export async function lakeMembers(sql: postgres.Sql): Promise<{ id: string; symbol: string }[]> {
  return sql<{ id: string; symbol: string }[]>`
    select distinct on (instrument_id) instrument_id::text as id, symbol
      from lab.membership
     where group_id = any(${LAB_LAKE_GROUPS as string[]}::text[]) and instrument_id is not null
       and (to_date is null or to_date > ${LAB_FROM}::date)
     order by instrument_id, from_date desc`;
}

/** Fetches every member's filed share counts (all again with `refresh`, else only those not yet fetched). */
export async function fetchShareCounts(
  sql: postgres.Sql,
  cloud: Pick<CloudData, 'filings'>,
  options: { refresh?: boolean; log?: (line: string) => void } = {},
): Promise<{ members: number; withCounts: number }> {
  for (const statement of LAB_SHARES_SCHEMA) await sql.unsafe(statement);
  const done = new Set(
    options.refresh
      ? []
      : (await sql<{ id: string }[]>`select instrument_id::text as id from lab.share_fetch`).map(
          (r) => r.id,
        ),
  );
  const members = (await lakeMembers(sql)).filter((m) => !done.has(m.id));
  let withCounts = 0;
  for (let i = 0; i < members.length; i += 50) {
    const batch = members.slice(i, i + 50);
    const { byId } = await cloud.filings('', batch);
    for (const m of batch) {
      const rows = shareRows(m.id, m.symbol, byId.get(m.id) ?? []);
      if (rows.length) withCounts += 1;
      await sql.begin(async (tx) => {
        await tx`delete from lab.share_count where instrument_id = ${m.id}::uuid`;
        if (rows.length)
          await tx`insert into lab.share_count ${tx(
            rows.map((r) => ({
              instrument_id: r.instrumentId,
              symbol: r.symbol,
              accession: r.accession,
              form: r.form,
              period_end: r.periodEnd,
              available_from: r.availableFrom,
              shares: r.shares,
            })),
          )}`;
        await tx`
          insert into lab.share_fetch (instrument_id, symbol, counts) values (${m.id}::uuid, ${m.symbol}, ${rows.length})
          on conflict (instrument_id) do update set symbol = excluded.symbol, counts = excluded.counts, fetched_at = now()`;
      });
    }
    options.log?.(
      `share counts: ${Math.min(i + 50, members.length)}/${members.length} members asked`,
    );
  }
  return { members: members.length, withCounts };
}

export interface ShareGap {
  symbol: string;
  /** Member-days since 2016 (either index) with no filed count in force. */
  memberDays: number;
  firstGap: string;
  lastGap: string;
}

/**
 * Members without a filed count in force on days they were in either index,
 * most member-days first: the list to fill by hand (former tickers) or flag.
 */
export async function shareGaps(sql: postgres.Sql): Promise<ShareGap[]> {
  for (const statement of LAB_SHARES_SCHEMA) await sql.unsafe(statement);
  const rows = await sql<
    { symbol: string; member_days: number; first_gap: string; last_gap: string }[]
  >`
    with days as (
      select distinct m.instrument_id, m.symbol, b.day
        from lab.membership m
        join lab.bar b on b.instrument_id = m.instrument_id and b.bar_size = '1d'
         and b.day >= greatest(m.from_date, ${LAB_FROM}::date)
         and (m.to_date is null or b.day < m.to_date)
       where m.group_id = any(${LAB_LAKE_GROUPS as string[]}::text[]) and m.instrument_id is not null)
    select d.symbol, count(*)::int as member_days, min(d.day)::text as first_gap, max(d.day)::text as last_gap
      from days d
     where not exists (
       select 1 from lab.share_count s
        where s.instrument_id = d.instrument_id and s.available_from::date < d.day)
     group by d.symbol order by 2 desc`;
  return rows.map((r) => ({
    symbol: r.symbol,
    memberDays: r.member_days,
    firstGap: r.first_gap,
    lastGap: r.last_gap,
  }));
}
