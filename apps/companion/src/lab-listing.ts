import type postgres from 'postgres';

/**
 * Is a member's listing the company that was in the index? (2026-12-17)
 *
 * The app links each S&P 500 membership period to a listing by ticker. A
 * ticker is often reused: CBS / ViacomCBS / Paramount (2016–2025) was linked to
 * today's PARA, whose history is zero volume with a 49-fold jump; Dow Inc.
 * (from 2019) carries the old Dow Chemical's prices to 2017 and then a frozen,
 * zero-volume stretch. So:
 *
 * 1. A stock's bar with zero volume is no bar: it is not stored, and stored
 *    ones are removed (market context, VIX among it, is left alone).
 * 2. A stock's history starts at its first real trading day for its time in
 *    the index: bars before a gap of more than 60 days that ends by 30 days
 *    after it first joined belong to another company and are removed.
 * 3. A membership period whose listing has bars on fewer than half of its
 *    sessions is treated as unpriced (`lab.listing_check`, read by the
 *    `lab.membership` view); it counts in the O315 bound.
 *
 * Where any of these change stored bars, that stock's features are worked out
 * again and every day is ranked again.
 */

export const LISTING_GAP_DAYS = 60;
export const LISTING_JOIN_SLACK_DAYS = 30;
export const LISTING_MIN_SHARE = 0.5;

/** Created before the `lab.membership` view, which reads it. */
export const LAB_LISTING_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS lab.listing_check (
     group_id text NOT NULL,
     symbol text NOT NULL,
     from_date date NOT NULL,
     instrument_id uuid NOT NULL,
     status text NOT NULL,
     sessions integer NOT NULL,
     priced integer NOT NULL,
     note text,
     checked_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (group_id, symbol, from_date)
   )`,
];

export interface ListingPass {
  /** Stocks whose stored bars changed (zero volume or another company's history removed). */
  cleaned: string[];
  /** Membership periods newly judged unpriced, or judged priced again. */
  changed: number;
}

/**
 * Applies rules 1–3 to what is stored. Idempotent: once clean, a pass changes
 * nothing (new bars are filtered as they are stored, see `realBars`).
 */
export async function vetListings(
  sql: postgres.Sql,
  /** The groups whose members the lake prices; a stock's first day counts across them all. */
  groups: readonly string[],
  labFrom: string,
  expected: string,
  marketIds: readonly string[],
  bar: string,
): Promise<ListingPass> {
  const market = marketIds.length ? marketIds : ['00000000-0000-0000-0000-000000000000'];
  const zero = await sql<{ id: string }[]>`
    delete from lab.bar where bar_size = ${bar} and volume <= 0
       and instrument_id <> all(${market}::uuid[])
    returning instrument_id::text as id`;
  const cut = await sql<{ id: string }[]>`
    with joined as (
      select coalesce(p.instrument_id, f.instrument_id) as id,
             min(greatest(p.from_date, ${labFrom}::date)) as first
        from companion.membership_period p
        left join lab.former_member f
          on p.instrument_id is null and f.symbol = p.symbol and f.status = 'verified'
       where p.group_id = any(${groups}::text[]) and (p.to_date is null or p.to_date > ${labFrom})
       group by 1),
    steps as (
      select b.instrument_id, b.day, lag(b.day) over (partition by b.instrument_id order by b.day) as prev
        from lab.bar b where b.bar_size = ${bar}
         and b.instrument_id in (select id from joined where id is not null)),
    starts as (
      select s.instrument_id, max(s.day) as start
        from steps s join joined j on j.id = s.instrument_id
       where s.prev is not null and s.day - s.prev > ${LISTING_GAP_DAYS}::int
         and s.day <= j.first + ${LISTING_JOIN_SLACK_DAYS}::int
       group by 1)
    delete from lab.bar b using starts s
     where b.instrument_id = s.instrument_id and b.bar_size = ${bar} and b.day < s.start
    returning b.instrument_id::text as id`;
  const cleaned = [...new Set([...zero, ...cut].map((r) => r.id))];
  if (cleaned.length) {
    await sql`delete from lab.feature where bar_size = ${bar} and instrument_id = any(${cleaned}::uuid[])`;
    await sql`
      update lab.bar_state s set first_day = b.first, last_day = b.last, updated_at = now()
        from (select instrument_id, min(day) as first, max(day) as last from lab.bar
               where bar_size = ${bar} and instrument_id = any(${cleaned}::uuid[])
               group by instrument_id) b
       where s.instrument_id = b.instrument_id and s.bar_size = ${bar}`;
  }

  // Rule 3: each period's sessions (SPY's days) against the listing's bars in it.
  const judged = await sql<{ changed: boolean }[]>`
    with spy as (
      select b.day from lab.bar b
       where b.bar_size = ${bar} and b.instrument_id = any(${market}::uuid[])
         and b.instrument_id = (select id from companion.instrument
                                 where symbol = 'SPY' and id = any(${market}::uuid[]) limit 1)),
    periods as (
      select p.group_id, p.symbol, p.from_date, coalesce(p.instrument_id, f.instrument_id) as id,
             greatest(p.from_date, ${labFrom}::date) as a,
             least(coalesce(p.to_date, ${expected}::date + 1), ${expected}::date + 1) as b
        from companion.membership_period p
        left join lab.former_member f
          on p.instrument_id is null and f.symbol = p.symbol and f.status = 'verified'
       where p.group_id = any(${groups}::text[]) and (p.to_date is null or p.to_date > ${labFrom})),
    counted as (
      select p.*, (select count(*) from spy where spy.day >= p.a and spy.day < p.b)::int as sessions,
             (select count(*) from lab.bar x where x.instrument_id = p.id and x.bar_size = ${bar}
                 and x.day >= p.a and x.day < p.b)::int as priced,
             exists (select 1 from lab.bar x where x.instrument_id = p.id and x.bar_size = ${bar}) as any_bars
        from periods p where p.id is not null),
    verdicts as (
      select group_id, symbol, from_date, id, sessions, priced,
             case when any_bars and sessions >= 20 and priced < ${LISTING_MIN_SHARE}::float8 * sessions
                  then 'rejected' else 'ok' end as status
        from counted),
    old as (select group_id, symbol, from_date, status from lab.listing_check),
    up as (
      insert into lab.listing_check (group_id, symbol, from_date, instrument_id, status, sessions, priced, note, checked_at)
      select v.group_id, v.symbol, v.from_date, v.id, v.status, v.sessions, v.priced,
             case when v.status = 'rejected'
                  then 'listing has real bars on ' || v.priced || ' of ' || v.sessions
                       || ' sessions in the index: likely another company'
             end, now()
        from verdicts v
      on conflict (group_id, symbol, from_date) do update set instrument_id = excluded.instrument_id,
        status = excluded.status, sessions = excluded.sessions, priced = excluded.priced,
        note = excluded.note, checked_at = now()
      returning group_id, symbol, from_date, status)
    select (o.status is distinct from u.status and (o.status = 'rejected' or u.status = 'rejected')) as changed
      from up u left join old o using (group_id, symbol, from_date)`;
  const changed = judged.filter((r) => r.changed).length;
  if (cleaned.length || changed) await sql`delete from lab.rank_state where bar_size = ${bar}`;
  return { cleaned, changed };
}

/** The first day of a gap of more than 60 days that ends by 30 days after joining. */
export function realStart(days: readonly string[], firstMember: string | null): string | null {
  if (!firstMember) return null;
  const limit = Date.parse(firstMember) + LISTING_JOIN_SLACK_DAYS * 86_400_000;
  let start: string | null = null;
  for (let i = 1; i < days.length; i++) {
    const d = Date.parse(days[i] as string);
    if (d > limit) break;
    if (d - Date.parse(days[i - 1] as string) > LISTING_GAP_DAYS * 86_400_000)
      start = days[i] as string;
  }
  return start;
}
