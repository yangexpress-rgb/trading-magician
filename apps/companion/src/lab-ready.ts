import { LAB_LIBRARY_VERSION } from '@tm/domain';
import type postgres from 'postgres';
import { rankMembers } from './lab';

/**
 * Whether a discovery run may read the store now (N842, ADR 0208). While a stock's features wait to
 * be worked out again (N839), or every day's ranks do, the store holds old and new values side by
 * side, and a run would mix them. That is so after a dividend re-bases a history, after a split or
 * a membership change, during the one-time repair (N840), and for the last days
 * each evening while corrected bars are followed up (N854).
 */

const BAR = '1d';

/** `python -m lab` ends with this code when it finds the store unfinished as it starts to read. */
export const LAB_WAIT_EXIT = 75;

/** Thrown by a run's work when the store turned out unfinished: the run waits, it has not failed. */
export class LabRunWaits extends Error {
  override name = 'LabRunWaits';
}

export const WAIT_UNKNOWN =
  'Waiting: the features or ranks were being worked out again as the run started to read them.';

/** Why a run has to wait, in one plain line for the run page, or null when it may start. */
export async function labNotReady(sql: postgres.Sql): Promise<string | null> {
  // A store the lab job has never worked on has nothing unfinished; the run gives its own reason.
  const [has] = await sql<{ mark: boolean; tables: boolean }[]>`
    select (select count(*) from information_schema.columns
             where table_schema = 'lab' and table_name = 'bar_state'
               and column_name in ('features_stale', 'features_from')) = 2 as mark,
           to_regclass('lab.feature') is not null and to_regclass('lab.rank_state') is not null
             and to_regclass('lab.former_member') is not null
             and to_regclass('lab.membership') is not null as tables`;
  if (has?.mark) {
    const [m] = await sql<{ n: number }[]>`
      select count(*)::int as n from lab.bar_state where bar_size = ${BAR} and (features_stale or features_from is not null)`;
    const n = m?.n ?? 0;
    if (n > 0)
      return `Waiting: the features of ${n.toLocaleString('en-US')} ${n === 1 ? 'stock are' : 'stocks are'} being worked out again. It starts by itself when they and the ranks are finished.`;
  }
  if (!has?.tables) return null;
  const [any] = await sql`
    select 1 from lab.feature where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION} limit 1`;
  if (!any) return null;
  const [state] = await sql<{ members: string; redo: boolean }[]>`
    select members, redo_from is not null as redo from lab.rank_state where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION}`;
  if (state && !state.redo && state.members === (await rankMembers(sql))) return null;
  return "Waiting: every day's ranks are being worked out again. It starts by itself when they are finished.";
}

/**
 * Why a discovery run has to wait, or null when it may start (N949). A run reads an unfinished
 * store too, leaving out the newest day and the stocks' days from a real correction still being
 * worked out again (the engine's `finished_store`). It waits only while no ranks are stored at all,
 * or while every day is ranked again for a change of members, which no old rows can stand for.
 */
export async function labRunBlocked(sql: postgres.Sql): Promise<string | null> {
  const [has] = await sql<{ tables: boolean }[]>`
    select to_regclass('lab.feature') is not null and to_regclass('lab.rank_state') is not null
       and to_regclass('lab.feature_rank') is not null and to_regclass('lab.former_member') is not null
       and to_regclass('lab.membership') is not null as tables`;
  if (!has?.tables) return null;
  const [any] = await sql`
    select 1 from lab.feature where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION} limit 1`;
  if (!any) return null;
  const [ranked] = await sql`
    select 1 from lab.feature_rank where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION} limit 1`;
  if (!ranked) return RANKS_WAIT;
  const [state] = await sql<{ members: string }[]>`
    select members from lab.rank_state where bar_size = ${BAR} and version = ${LAB_LIBRARY_VERSION}`;
  if (state && state.members !== (await rankMembers(sql))) return RANKS_WAIT;
  return null;
}

const RANKS_WAIT =
  "Waiting: every day's ranks are being worked out again. It starts by itself when they are finished.";
