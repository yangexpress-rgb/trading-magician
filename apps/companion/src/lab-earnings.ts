import { FOREIGN_EARNINGS, nyDate } from '@tm/domain';
import type postgres from 'postgres';

/**
 * Members' earnings releases for the index outlook's earnings feature (spec §5 family 3;
 * Phase 2 step 1). US members: the app's EDGAR 8-K item 2.02 releases (acceptance time,
 * the `events` request); foreign filers: the checked table of reading 21. Each row is the
 * New York trading day it belongs to and whether it came before the open, during the
 * session or after the close. Former members the app no longer lists have no 8-K rows:
 * `earningsCoverage` says how much weight that leaves without one.
 */
export const LAB_EARNINGS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS lab.earnings_release (
     instrument_id uuid NOT NULL,
     symbol text NOT NULL,
     day date NOT NULL,
     session text NOT NULL CHECK (session IN ('before_open', 'during_session', 'after_close')),
     announced_at timestamptz,
     source text NOT NULL CHECK (source IN ('edgar_8k', 'foreign')),
     confidence text NOT NULL CHECK (confidence IN ('confirmed', 'assumed', 'flagged')),
     PRIMARY KEY (instrument_id, day, source)
   )`,
];

export type EarningsSession = 'before_open' | 'during_session' | 'after_close';

const nyClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** Where an 8-K accepted at this instant falls in its New York day. */
export function releaseSession(at: Date): { day: string; session: EarningsSession } {
  const [h, m] = nyClock.format(at).split(':').map(Number) as [number, number];
  const minutes = h * 60 + m;
  return {
    day: nyDate(at),
    session:
      minutes < 9 * 60 + 30 ? 'before_open' : minutes >= 16 * 60 ? 'after_close' : 'during_session',
  };
}

export interface EarningsSource {
  /** The app's earnings releases per instrument id (the `events` request). */
  events(
    reads: ReadonlyMap<string, ReadonlySet<string>>,
  ): Promise<{ earnings: ReadonlyMap<string, readonly { announcedAt: string }[]> }>;
}

export interface EarningsFetchResult {
  members: number;
  withReleases: number;
  edgarRows: number;
  foreignRows: number;
}

/** Fetches every index member's 8-K releases and stores them with the foreign table. */
export async function fetchEarningsReleases(
  sql: postgres.Sql,
  cloud: EarningsSource,
  options: { log?: (line: string) => void } = {},
): Promise<EarningsFetchResult> {
  for (const statement of LAB_EARNINGS_SCHEMA) await sql.unsafe(statement);
  const members = await sql<{ instrument_id: string; symbol: string }[]>`
    select distinct on (instrument_id) instrument_id::text, symbol
      from lab.membership
     where group_id in ('sp500', 'ndx') and instrument_id is not null
     order by instrument_id, to_date desc nulls first`;
  const symbolOf = new Map(members.map((m) => [m.instrument_id, m.symbol]));
  const data = await cloud.events(
    new Map(members.map((m) => [m.instrument_id, new Set(['earnings.sue_ts'])])),
  );
  const rows: {
    instrument_id: string;
    symbol: string;
    day: string;
    session: EarningsSession;
    announced_at: string | null;
    source: 'edgar_8k' | 'foreign';
    confidence: string;
  }[] = [];
  let withReleases = 0;
  for (const [id, releases] of data.earnings) {
    const symbol = symbolOf.get(id);
    if (!symbol || releases.length === 0) continue;
    withReleases++;
    const seen = new Set<string>();
    for (const r of releases) {
      const at = new Date(r.announcedAt);
      if (Number.isNaN(at.getTime())) continue;
      const { day, session } = releaseSession(at);
      if (seen.has(day)) continue;
      seen.add(day);
      // The acceptance time proves a release before the open or after the close only when it
      // falls there; one accepted during the session may have gone out earlier.
      rows.push({
        instrument_id: id,
        symbol,
        day,
        session,
        announced_at: at.toISOString(),
        source: 'edgar_8k',
        confidence: session === 'during_session' ? 'assumed' : 'confirmed',
      });
    }
  }
  const edgarRows = rows.length;
  // Foreign filers by the symbol they were members under, on the day they were members.
  const periods = await sql<
    { instrument_id: string; symbol: string; from: string; to: string | null }[]
  >`
    select instrument_id::text, symbol, from_date::text as from, to_date::text as to
      from lab.membership where group_id in ('sp500', 'ndx') and instrument_id is not null`;
  for (const f of FOREIGN_EARNINGS) {
    const period =
      periods.find(
        (p) => p.symbol === f.symbol && p.from <= f.day && (p.to === null || f.day < p.to),
      ) ?? periods.find((p) => p.symbol === f.symbol);
    if (!period) continue;
    rows.push({
      instrument_id: period.instrument_id,
      symbol: f.symbol,
      day: f.day,
      session: f.session,
      announced_at: null,
      source: 'foreign',
      confidence: f.confidence,
    });
  }
  // Arrays go as text and are cast in SQL: the connection is shared with drizzle, which
  // replaces postgres.js's date and timestamp serializers (Mac, 2026-12-18).
  await sql.begin(async (tx) => {
    await tx`delete from lab.earnings_release`;
    for (let i = 0; i < rows.length; i += 2_000) {
      const part = rows.slice(i, i + 2_000);
      await tx`
        insert into lab.earnings_release (instrument_id, symbol, day, session, announced_at, source, confidence)
        select * from unnest(
          ${part.map((r) => r.instrument_id)}::text[]::uuid[], ${part.map((r) => r.symbol)}::text[],
          ${part.map((r) => r.day)}::text[]::date[], ${part.map((r) => r.session)}::text[],
          ${part.map((r) => r.announced_at)}::text[]::timestamptz[], ${part.map((r) => r.source)}::text[],
          ${part.map((r) => r.confidence)}::text[])
        on conflict do nothing`;
    }
  });
  const result = {
    members: members.length,
    withReleases,
    edgarRows,
    foreignRows: rows.length - edgarRows,
  };
  options.log?.(
    `earnings: ${result.withReleases} of ${result.members} member(s) have 8-K releases (${result.edgarRows} rows); ${result.foreignRows} foreign rows`,
  );
  return result;
}

/** Per index and year: member-days, and how many of them belong to a company with any release on file. */
export async function earningsCoverage(
  sql: postgres.Sql,
): Promise<{ group: string; year: number; memberDays: number; covered: number }[]> {
  for (const statement of LAB_EARNINGS_SCHEMA) await sql.unsafe(statement);
  return sql<{ group: string; year: number; memberDays: number; covered: number }[]>`
    with days as (
      select m.group_id, m.instrument_id, extract(year from b.day)::int as year
        from lab.membership m
        join lab.bar b on b.instrument_id = m.instrument_id and b.bar_size = '1d'
         and b.day >= m.from_date and (m.to_date is null or b.day < m.to_date)
       where m.group_id in ('sp500', 'ndx') and m.instrument_id is not null
         and b.day >= '2016-01-04')
    select d.group_id as "group", d.year, count(*)::int as "memberDays",
           count(*) filter (where exists (
             select 1 from lab.earnings_release e
              where e.instrument_id = d.instrument_id
                and extract(year from e.day)::int = d.year))::int as covered
      from days d group by d.group_id, d.year order by 1, 2`;
}
