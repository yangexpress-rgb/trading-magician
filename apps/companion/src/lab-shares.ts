import type { FundamentalObservation } from '@tm/domain';
import type postgres from 'postgres';
import type { CloudData } from './cloud-data';
import { LAB_FROM, LAB_LAKE_GROUPS } from './lab';
import { inCikRange, memberCiks } from './lab-member-ciks';

/**
 * Members' share counts as filed, for the index outlook's member rebuild
 * (spec v1.3 §5, reading 3 agreed 2026-12-18). Through the cloud's company
 * feed (SEC EDGAR), each member's cover-page share count (all classes added
 * up; the balance sheet's when the cover page has none) is kept one row a
 * filing, with the filing's acceptance time: the first instant the count may
 * be used. Later restatements never replace a filed count.
 *
 * EDGAR finds companies by today's ticker, which a former member no longer
 * has: `lab-member-ciks.ts` names each member's SEC number (two, with the
 * hand-over day, across a holding-company change). The company feed carries
 * only counts given for the whole company, so a cover page that lists each
 * share class apart (Meta, Mastercard, Comcast) gives none; for those the
 * income statement's weighted-average count is kept as well, in a table of
 * its own (reading 27). `lab-shares gaps` lists the members still without.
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
  // Weighted-average share counts from the income statement, one a filing (reading 27).
  `CREATE TABLE IF NOT EXISTS lab.share_weighted (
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
  `ALTER TABLE lab.share_fetch ADD COLUMN IF NOT EXISTS weighted integer`,
];

/**
 * The cloud's company feed gives weighted-average share counts since this
 * instant: a company it last read before then is read again, once.
 */
export const WEIGHTED_SHARES_SINCE = '2026-12-19T00:00:00.000Z';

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

export interface WeightedShareRow {
  instrumentId: string;
  symbol: string;
  accession: string;
  form: string;
  periodEnd: string;
  availableFrom: string;
  shares: number;
}

/**
 * The weighted-average share counts among a company's observations: one a
 * filing, for the newest period it reports. The income statement's count is
 * an average over the period, not a count on a date; the rebuild uses it
 * where no filed count is usable (a cover page that lists each share class
 * apart never reaches the company feed), and says how much weight rests on it.
 */
export function weightedShareRows(
  instrumentId: string,
  symbol: string,
  observations: readonly FundamentalObservation[],
): WeightedShareRow[] {
  const newest = new Map<string, FundamentalObservation>();
  for (const o of observations) {
    if (o.field !== 'weighted_shares') continue;
    const shares = Number(o.value);
    if (!Number.isFinite(shares) || shares <= 0) continue;
    const had = newest.get(o.accession);
    if (!had || o.periodEnd > had.periodEnd) newest.set(o.accession, o);
  }
  return [...newest.values()]
    .sort((a, b) => a.availableFrom.localeCompare(b.availableFrom))
    .map((o) => ({
      instrumentId,
      symbol,
      accession: o.accession,
      form: o.form,
      periodEnd: o.periodEnd,
      availableFrom: o.availableFrom,
      shares: Number(o.value),
    }));
}

/** Rows from more than one SEC number for one member: the first per filing kept. */
export function mergeShareRows<R extends { accession: string; availableFrom: string }>(
  ...lists: R[][]
): R[] {
  const seen = new Set<string>();
  return lists
    .flat()
    .filter((r) => !seen.has(r.accession) && seen.add(r.accession))
    .sort((a, b) => a.availableFrom.localeCompare(b.availableFrom));
}

export interface LakeMember {
  id: string;
  symbol: string;
  /** The day the member last left an index; null while it is one. */
  lastTo: string | null;
}

/** Every priced member of either index since the lake's first day: its id, latest symbol and last day. */
export async function lakeMembers(sql: postgres.Sql): Promise<LakeMember[]> {
  return sql<LakeMember[]>`
    select distinct on (m.instrument_id) m.instrument_id::text as id, m.symbol, t.last_to as "lastTo"
      from lab.membership m
      join (select instrument_id,
                   case when bool_or(to_date is null) then null else max(to_date)::text end as last_to
              from lab.membership
             where group_id = any(${LAB_LAKE_GROUPS as string[]}::text[])
             group by instrument_id) t on t.instrument_id = m.instrument_id
     where m.group_id = any(${LAB_LAKE_GROUPS as string[]}::text[]) and m.instrument_id is not null
       and (m.to_date is null or m.to_date > ${LAB_FROM}::date)
     order by m.instrument_id, m.from_date desc`;
}

type Observations = readonly FundamentalObservation[];

/**
 * What to ask the cloud for a batch of members, and how to read the answers:
 * each member's SEC numbers from the table (one request list a number, since
 * an answer is keyed by member), or its ticker when the table has none.
 */
export function shareRequests(batch: readonly LakeMember[]): {
  passes: { id: string; symbol: string; cik?: number }[][];
  /** The observations of a member across the passes, each number's kept to its days. */
  read: (member: LakeMember, answers: ReadonlyMap<string, Observations>[]) => Observations[];
} {
  const ciks = new Map(batch.map((m) => [m.id, memberCiks(m.symbol, m.lastTo)]));
  const depth = Math.max(1, ...[...ciks.values()].map((rows) => rows.length));
  const passes = Array.from({ length: depth }, (_, n) =>
    batch.flatMap((m) => {
      const rows = ciks.get(m.id) ?? [];
      if (rows.length === 0) return n === 0 ? [{ id: m.id, symbol: m.symbol }] : [];
      const row = rows[n];
      return row ? [{ id: m.id, symbol: m.symbol, cik: row.cik }] : [];
    }),
  );
  return {
    passes,
    read: (member, answers) => {
      const rows = ciks.get(member.id) ?? [];
      return answers.map((byId, n) => {
        const observations = byId.get(member.id) ?? [];
        const row = rows[n];
        return row ? observations.filter((o) => inCikRange(row, o.availableFrom)) : observations;
      });
    },
  };
}

/** Fetches every member's filed share counts (all again with `refresh`, else only those not yet fetched). */
export async function fetchShareCounts(
  sql: postgres.Sql,
  cloud: Pick<CloudData, 'filings'>,
  options: { refresh?: boolean; log?: (line: string) => void } = {},
): Promise<{ members: number; withCounts: number; withWeighted: number }> {
  for (const statement of LAB_SHARES_SCHEMA) await sql.unsafe(statement);
  // A member fetched before the weighted counts existed (`weighted` unset) is fetched again.
  const done = new Set(
    options.refresh
      ? []
      : (
          await sql<{ id: string }[]>`
            select instrument_id::text as id from lab.share_fetch where weighted is not null`
        ).map((r) => r.id),
  );
  const load = { syncedSince: new Date(WEIGHTED_SHARES_SINCE) };
  const members = (await lakeMembers(sql)).filter((m) => !done.has(m.id));
  let withCounts = 0;
  let withWeighted = 0;
  for (let i = 0; i < members.length; i += 50) {
    const batch = members.slice(i, i + 50);
    const { passes, read } = shareRequests(batch);
    const answers: Map<string, FundamentalObservation[]>[] = [];
    for (const pass of passes)
      answers.push(pass.length ? (await cloud.filings('', pass, load)).byId : new Map());
    for (const m of batch) {
      const lists = read(m, answers);
      const rows = mergeShareRows(...lists.map((list) => shareRows(m.id, m.symbol, list)));
      const weighted = mergeShareRows(
        ...lists.map((list) => weightedShareRows(m.id, m.symbol, list)),
      );
      if (rows.length) withCounts += 1;
      if (weighted.length) withWeighted += 1;
      await sql.begin(async (tx) => {
        await tx`delete from lab.share_weighted where instrument_id = ${m.id}::uuid`;
        if (weighted.length)
          await tx`insert into lab.share_weighted ${tx(
            weighted.map((r) => ({
              instrument_id: r.instrumentId,
              symbol: r.symbol,
              accession: r.accession,
              form: r.form,
              period_end: r.periodEnd,
              available_from: r.availableFrom,
              shares: r.shares,
            })),
          )}`;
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
          insert into lab.share_fetch (instrument_id, symbol, counts, weighted)
          values (${m.id}::uuid, ${m.symbol}, ${rows.length}, ${weighted.length})
          on conflict (instrument_id) do update
            set symbol = excluded.symbol, counts = excluded.counts, weighted = excluded.weighted,
                fetched_at = now()`;
      });
    }
    options.log?.(
      `share counts: ${Math.min(i + 50, members.length)}/${members.length} members asked`,
    );
  }
  return { members: members.length, withCounts, withWeighted };
}

export interface ShareGap {
  symbol: string;
  /** Member-days since 2016 (either index) with no filed or weighted-average count in force. */
  memberDays: number;
  firstGap: string;
  lastGap: string;
}

/**
 * Members with neither a usable filed count (none, or only counts rejected
 * against the diluted share count) nor a weighted-average count in force on
 * days they were in either index, most member-days first: the list to fill
 * with a dated estimate or flag.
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
       and not exists (
       select 1 from lab.share_weighted w
        where w.instrument_id = d.instrument_id and w.available_from::date < d.day)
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
