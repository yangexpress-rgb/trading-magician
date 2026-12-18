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
  `ALTER TABLE lab.share_count ADD COLUMN IF NOT EXISTS implied_diluted double precision`,
  `ALTER TABLE lab.share_count ADD COLUMN IF NOT EXISTS share_check text NOT NULL DEFAULT 'no_check'`,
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
  /** Net income over diluted EPS (trailing year) known when the count was filed, if any. */
  impliedDiluted: number | null;
  /** 'ok', 'no_check' (no diluted figure to compare) or 'off_diluted' (rejected: over 1.5 times off). */
  check: ShareCheck;
}

export type ShareCheck = 'ok' | 'no_check' | 'off_diluted';

/** A filed count more than this many times off the diluted share count is rejected (COP's cover ~1,000x, WFC 2023-08 half). */
export const SHARE_CHECK_RATIO = 1.5;
/** Diluted EPS this close to zero says nothing about the share count. */
const MIN_EPS_FOR_CHECK = 0.05;

/**
 * Former holding companies' SEC numbers, read besides today's ticker's: their
 * filings hold the members' share counts (and earnings) before the holding
 * company changed. Measured on the Mac, 2026-12-18.
 */
export const LAB_SHARE_OLD_CIKS: Readonly<Record<string, number>> = {
  XOM: 34088,
  BLK: 1364742,
  DIS: 1001039,
  AVGO: 1649338,
  CI: 701221,
  FOX: 1308161,
  APA: 6769,
  DD: 30554,
  DOW: 29915,
};

/**
 * The share counts among a company's point-in-time observations: one a filing,
 * for the newest period it gives (later filings restate older quarters), with
 * a check against the diluted share count implied by the same filings.
 */
export function shareRows(
  instrumentId: string,
  symbol: string,
  observations: readonly FundamentalObservation[],
): ShareRow[] {
  const newest = new Map<string, FundamentalObservation>();
  for (const o of observations) {
    if (o.field !== 'shares') continue;
    const shares = Number(o.value);
    if (!Number.isFinite(shares) || shares <= 0) continue;
    const had = newest.get(o.accession);
    if (!had || o.periodEnd > had.periodEnd) newest.set(o.accession, o);
  }
  const known = (field: string, at: string) => {
    let last: FundamentalObservation | undefined;
    for (const o of observations) {
      if (o.field === field && o.availableFrom <= at && (!last || o.periodEnd >= last.periodEnd))
        last = o;
    }
    return last;
  };
  return [...newest.values()]
    .sort((a, b) => a.availableFrom.localeCompare(b.availableFrom))
    .map((o) => {
      const shares = Number(o.value);
      const ni = known('net_income_ttm', o.availableFrom);
      const eps = known('eps_ttm', o.availableFrom);
      const epsValue = eps ? Number(eps.value) : NaN;
      const impliedDiluted =
        ni && eps && ni.periodEnd === eps.periodEnd && Math.abs(epsValue) >= MIN_EPS_FOR_CHECK
          ? Number(ni.value) / epsValue
          : null;
      const ratio = impliedDiluted && impliedDiluted > 0 ? shares / impliedDiluted : null;
      const check: ShareCheck =
        ratio === null
          ? 'no_check'
          : ratio > SHARE_CHECK_RATIO || ratio < 1 / SHARE_CHECK_RATIO
            ? 'off_diluted'
            : 'ok';
      return {
        instrumentId,
        symbol,
        accession: o.accession,
        form: o.form,
        periodEnd: o.periodEnd,
        availableFrom: o.availableFrom,
        shares,
        impliedDiluted: impliedDiluted && impliedDiluted > 0 ? impliedDiluted : null,
        check,
      };
    });
}

/** Rows from more than one SEC number for one member: the first per filing kept. */
export function mergeShareRows(...lists: ShareRow[][]): ShareRow[] {
  const seen = new Set<string>();
  return lists
    .flat()
    .filter((r) => !seen.has(r.accession) && seen.add(r.accession))
    .sort((a, b) => a.availableFrom.localeCompare(b.availableFrom));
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
    const formers = batch.flatMap((m) => {
      const cik = LAB_SHARE_OLD_CIKS[m.symbol];
      return cik ? [{ id: m.id, symbol: m.symbol, cik }] : [];
    });
    const former = formers.length ? (await cloud.filings('', formers)).byId : new Map();
    for (const m of batch) {
      const rows = mergeShareRows(
        shareRows(m.id, m.symbol, byId.get(m.id) ?? []),
        shareRows(m.id, m.symbol, former.get(m.id) ?? []),
      );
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
              implied_diluted: r.impliedDiluted,
              share_check: r.check,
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
 * Members without a usable filed count (none, or only counts rejected against
 * the diluted share count) in force on days they were in either index,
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
        where s.instrument_id = d.instrument_id and s.available_from::date < d.day
          and s.share_check <> 'off_diluted')
     group by d.symbol order by 2 desc`;
  return rows.map((r) => ({
    symbol: r.symbol,
    memberDays: r.member_days,
    firstGap: r.first_gap,
    lastGap: r.last_gap,
  }));
}

export interface RejectedShareCount {
  symbol: string;
  accession: string;
  periodEnd: string;
  shares: number;
  impliedDiluted: number;
}

/** Filed counts rejected against the diluted share count, largest mismatch first. */
export async function rejectedShareCounts(sql: postgres.Sql): Promise<RejectedShareCount[]> {
  for (const statement of LAB_SHARES_SCHEMA) await sql.unsafe(statement);
  const rows = await sql<
    { symbol: string; accession: string; period_end: string; shares: number; implied: number }[]
  >`
    select symbol, accession, period_end::text, shares, implied_diluted as implied
      from lab.share_count where share_check = 'off_diluted'
     order by greatest(shares / implied_diluted, implied_diluted / shares) desc`;
  return rows.map((r) => ({
    symbol: r.symbol,
    accession: r.accession,
    periodEnd: r.period_end,
    shares: r.shares,
    impliedDiluted: r.implied,
  }));
}
