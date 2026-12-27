import type postgres from 'postgres';

/**
 * Which member list Pattern Lab reads (N904, ADR 0229).
 *
 * N880 corrected 18 index periods that were priced as another company or counted twice, and N882 kept
 * the companion on the list as it was. This switch moves Pattern Lab's discovery, ranks and checks to
 * the corrected list (`lab.pattern_membership`, lab-former.ts). Everything else, the index outlook
 * above all, stays on the held list (`lab.membership`): its corrected version starts from that one.
 *
 * Both lists are pulled from the app side by side. A company only the corrected list names has no
 * download of its own here: its bars come from the Mac Studio's market store (lab-copy.ts).
 */

export type MemberList = 'held' | 'corrected';

export interface MemberListStatus {
  list: MemberList;
  /** Periods in the corrected list, 0 before the first pull that brings it. */
  corrected: number;
  /** Periods only one of the two lists has, in either's own words. */
  changed: { list: MemberList; group: string; symbol: string; from: string; to: string | null }[];
  /** Corrected periods within the lake that name no company to price. */
  unpriced: string[];
}

export async function memberList(sql: postgres.Sql): Promise<MemberList> {
  const [row] = await sql<{ list: MemberList }[]>`select list from lab.pattern_list`;
  return row?.list ?? 'held';
}

export async function memberListStatus(sql: postgres.Sql): Promise<MemberListStatus> {
  const list = await memberList(sql);
  const [n] = await sql<
    { n: number }[]
  >`select count(*)::int as n from companion.membership_corrected`;
  const rows = await sql<
    {
      list: MemberList;
      group: string;
      symbol: string;
      from: string;
      to: string | null;
      id: string | null;
    }[]
  >`
    with h as (select group_id, symbol, from_date, to_date, instrument_id from companion.membership_period),
         c as (select group_id, symbol, from_date, to_date, instrument_id from companion.membership_corrected),
         d as (select 'held' as list, x.* from (table h except table c) x
               union all select 'corrected', x.* from (table c except table h) x)
    select list, group_id as "group", symbol, from_date::text as "from", to_date::text as "to",
           instrument_id::text as id
      from d order by group_id, symbol, from_date, list desc`;
  return {
    list,
    corrected: n?.n ?? 0,
    changed: rows.map(({ id: _, ...r }) => r),
    unpriced: rows
      .filter((r) => r.list === 'corrected' && !r.id)
      .map((r) => `${r.symbol} from ${r.from}`),
  };
}

/** Why the corrected list can't be used now, or null. */
export function refusal(status: MemberListStatus, copying: boolean): string | null {
  if (!status.corrected)
    return 'The corrected list is not here yet: the companion pulls it once a day and at every start.';
  if (status.unpriced.length)
    return `The corrected list names no company to price for ${status.unpriced.join(', ')}.`;
  if (!copying)
    return 'Some companies in the corrected list have their prices only in the market store: switch lab-bars copy on first.';
  return null;
}

/**
 * Switches the list. The next lab pass brings what is missing and ranks every day again; until then
 * discovery runs wait, those about to start and those about to read the store (lab-ready.ts, lab/db.py).
 */
export async function setMemberList(sql: postgres.Sql, list: MemberList): Promise<void> {
  await sql.begin(async (tx) => {
    const was = (await tx<{ list: string }[]>`select list from lab.pattern_list for update`)[0];
    if ((was?.list ?? 'held') === list) return;
    await tx`
      insert into lab.pattern_list (list) values (${list})
      on conflict (one) do update set list = excluded.list, set_at = now()`;
    await tx`
      update lab.rank_state set redo_from = (select min(day) from lab.market)
       where exists (select 1 from lab.market)`;
  });
}

export function memberListLines(s: MemberListStatus): string[] {
  const periods = (list: MemberList) => s.changed.filter((c) => c.list === list);
  const say = (list: MemberList) =>
    periods(list)
      .map((c) => `${c.group} ${c.symbol} ${c.from} to ${c.to ?? 'now'}`)
      .join('; ') || 'none';
  return [
    `Pattern Lab reads the ${s.list === 'corrected' ? 'corrected member list' : 'member list as it was before the corrections'}. The index outlook stays on the earlier list either way.`,
    `Only in the corrected list (${periods('corrected').length}): ${say('corrected')}`,
    `Only in the earlier list (${periods('held').length}): ${say('held')}`,
    ...(s.unpriced.length ? [`Without a company to price: ${s.unpriced.join(', ')}`] : []),
  ];
}
