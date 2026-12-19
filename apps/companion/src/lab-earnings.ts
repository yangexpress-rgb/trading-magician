import { FOREIGN_EARNINGS, nyDate } from '@tm/domain';
import type postgres from 'postgres';
import { inCikRange, memberCiks } from './lab-member-ciks';

/**
 * Members' earnings releases for the index outlook's earnings feature (spec §5 family 3;
 * Phase 2 step 1, reading 37). US members: every 8-K with item 2.02 in the SEC's own
 * submission files, read on this computer for each member's SEC number (`lab-member-ciks`,
 * former members and holding-company changes included), from 2016. Foreign filers: the
 * checked table of reading 21. Each row is the New York trading day it belongs to and
 * whether it came before the open, during the session or after the close.
 *
 * Why not the app's releases: the app holds them only from February 2024, and it reads
 * EDGAR's `acceptanceDateTime` as New York wall time, so its times are 4 or 5 hours late
 * (Mac, 2026-12-18: Apple's 2026-07-30 release at 16:30 New York is 20:30:28Z at the SEC).
 * Here the time is read as the instant it is (UTC), and `fetchEarningsReleases` reports how
 * many acceptance times fall outside EDGAR's filing hours (06:00-22:00 New York), which
 * would show at once if that reading were wrong.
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

/** One page of a company's filing list (data.sec.gov submissions). */
export interface SecFilingPage {
  accessionNumber: string[];
  filingDate: string[];
  acceptanceDateTime?: string[];
  form: string[];
  items?: string[];
}

export interface SecSubmissionsFile {
  filings: {
    recent: SecFilingPage;
    files?: { name: string; filingFrom: string; filingTo: string }[];
  };
}

/** Reads a path on data.sec.gov (``/submissions/...``) and returns its JSON. */
export type SecRead = (path: string) => Promise<unknown>;

const SEC_DATA = 'https://data.sec.gov';
const EMAIL = /^[^\s@<>()"]{1,64}@[^\s@<>()"]{1,190}\.[A-Za-z]{2,}$/;

/**
 * data.sec.gov with the User-Agent the SEC asks of automated clients (a name and a
 * contact), at most eight requests a second, three tries on throttling. The contact is the
 * owner's, kept in this computer's companion settings, and never printed.
 */
export function secReader(
  contact: string,
  fetchFn: typeof fetch = fetch,
  spacingMs = 125,
): SecRead {
  if (!EMAIL.test(contact.trim())) throw new Error('The SEC contact is not an email address');
  const headers = {
    'user-agent': `TradingMagicianCompanion/1.0 (${contact.trim()})`,
    accept: 'application/json',
  };
  let next = 0;
  return async (path) => {
    for (let attempt = 0; ; attempt++) {
      const now = Date.now();
      const at = Math.max(now, next);
      next = at + spacingMs;
      if (at > now) await new Promise((r) => setTimeout(r, at - now));
      const res = await fetchFn(`${SEC_DATA}${path}`, { headers });
      if (res.ok) return res.json();
      if (res.status === 404) return null;
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 2_000 * (attempt + 1)));
        continue;
      }
      throw new Error(`SEC EDGAR answered ${res.status} for ${path.split('?')[0]}`);
    }
  };
}

const RELEASES_FROM = '2016-01-01';

/** EDGAR's acceptance time as the instant it is (UTC), or null when absent or unreadable. */
export function acceptedAt(raw: string | undefined): Date | null {
  if (!raw || !/(Z|[+-]\d{2}:?\d{2})$/.test(raw)) return null;
  const at = new Date(raw);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** The 8-Ks with item 2.02 on a page (amendments are corrections, not new releases). */
export function resultsFilings(
  page: SecFilingPage,
): { accession: string; at: Date | null; filed: string }[] {
  const out: { accession: string; at: Date | null; filed: string }[] = [];
  page.accessionNumber.forEach((accession, i) => {
    const items = (page.items?.[i] ?? '').split(',').map((s) => s.trim());
    if (page.form[i] !== '8-K' || !items.includes('2.02')) return;
    const filed = page.filingDate[i] ?? '';
    if (filed < RELEASES_FROM) return;
    out.push({ accession, at: acceptedAt(page.acceptanceDateTime?.[i]), filed });
  });
  return out;
}

/** A company's 8-K item 2.02 filings since 2016: the recent list and the older pages it names. */
export async function companyResults(read: SecRead, cik: number) {
  const padded = String(cik).padStart(10, '0');
  const sub = (await read(`/submissions/CIK${padded}.json`)) as SecSubmissionsFile | null;
  if (!sub) return [];
  const found = resultsFilings(sub.filings.recent);
  for (const f of sub.filings.files ?? []) {
    if (f.filingTo < RELEASES_FROM) continue;
    const page = (await read(`/submissions/${f.name}`)) as SecFilingPage | null;
    if (page) found.push(...resultsFilings(page));
  }
  return found;
}

export interface EarningsFetchResult {
  members: number;
  withReleases: number;
  withoutNumber: string[];
  edgarRows: number;
  withoutTime: number;
  outsideFilingHours: number;
  foreignRows: number;
}

const nyHour = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  hourCycle: 'h23',
});

/** Fetches every index member's 8-K releases from the SEC and stores them with the foreign table. */
export async function fetchEarningsReleases(
  sql: postgres.Sql,
  read: SecRead,
  options: { log?: (line: string) => void } = {},
): Promise<EarningsFetchResult> {
  for (const statement of LAB_EARNINGS_SCHEMA) await sql.unsafe(statement);
  // Each member's latest symbol and the day it last left (null while it is a member).
  const members = await sql<{ instrument_id: string; symbol: string; last_to: string | null }[]>`
    select distinct on (instrument_id) instrument_id::text, symbol, to_date::text as last_to
      from lab.membership
     where group_id in ('sp500', 'ndx') and instrument_id is not null
     order by instrument_id, to_date desc nulls first`;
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
  let withoutTime = 0;
  let outsideFilingHours = 0;
  const withoutNumber: string[] = [];
  const foreign = new Set(FOREIGN_EARNINGS.map((f) => f.symbol));
  let done = 0;
  for (const m of members) {
    done++;
    if (done % 100 === 0) options.log?.(`earnings: ${done} of ${members.length} members read`);
    const numbers = memberCiks(m.symbol, m.last_to);
    if (numbers.length === 0) {
      if (!foreign.has(m.symbol)) withoutNumber.push(m.symbol);
      continue;
    }
    const byDay = new Map<string, Date>();
    for (const n of numbers) {
      for (const f of await companyResults(read, n.cik)) {
        if (!f.at) {
          withoutTime++;
          continue;
        }
        if (!inCikRange(n, f.at.toISOString())) continue;
        const hour = Number(nyHour.format(f.at));
        if (hour < 6 || hour >= 22) outsideFilingHours++;
        const { day } = releaseSession(f.at);
        const seen = byDay.get(day);
        // Two filings the same day are one release: the first one's time.
        if (!seen || f.at < seen) byDay.set(day, f.at);
      }
    }
    if (byDay.size) withReleases++;
    for (const [day, at] of byDay) {
      const { session } = releaseSession(at);
      // The acceptance time proves a release before the open or after the close only when it
      // falls there; one accepted during the session may have gone out earlier.
      rows.push({
        instrument_id: m.instrument_id,
        symbol: m.symbol,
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
    withoutNumber,
    edgarRows,
    withoutTime,
    outsideFilingHours,
    foreignRows: rows.length - edgarRows,
  };
  options.log?.(
    `earnings: ${result.withReleases} of ${result.members} member(s) have 8-K releases (${result.edgarRows} rows); ${result.foreignRows} foreign rows`,
  );
  options.log?.(
    `earnings: ${withoutTime} filing(s) without an acceptance time left out; ${outsideFilingHours} acceptance time(s) outside EDGAR's 06:00-22:00 New York hours` +
      (withoutNumber.length ? `; no SEC number for ${withoutNumber.join(', ')}` : ''),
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
