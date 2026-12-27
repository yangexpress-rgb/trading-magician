import {
  OutlookCallInput,
  outlookPriorSession,
  outlookSnapshotCounts,
  type OutlookCall,
  type OutlookIndex,
  type OutlookOutcome,
  type OutlookOutcomePush,
  type OutlookSnapshot,
  type OutlookSnapshotPush,
  type OutlookStoredSnapshot,
} from '@tm/domain';
import { sql } from 'drizzle-orm';
import { evaluateRules } from './alert-rules';
import type { Database, Transaction } from './client';

/**
 * Daily index outlook (ML spec v1.4). The owner's pre-open call (§6b, N793,
 * ADR 0214): entered in the app by an admin before the session's 09:30 open;
 * an entry is never changed, a later one replaces it until the open and the
 * last is scored (N794). The ML host's frozen snapshots and the session's
 * outcomes (§4, §9, N794, ADR 0215): stored as they arrive with the server's
 * time, so the app scores the numbers and the calls itself.
 */

type Db = Database | Transaction;

/** Why a call was not stored, in words for the form. */
export class OutlookCallRefused extends Error {}

interface CallRow extends Record<string, unknown> {
  day: string;
  index_id: string;
  direction: string;
  confidence: number;
  reason: string | null;
  entered_at: Date | string;
  revisions: number;
}

const ENTRY_COLUMNS = sql`to_char(day, 'YYYY-MM-DD') as day, index_id, direction, confidence, reason, entered_at`;
/** The last entry per session and index, with how many it replaced. */
const lastEntries = (where: ReturnType<typeof sql>) => sql`
  select * from (
    select distinct on (c.day, c.index_id) ${ENTRY_COLUMNS},
           (count(*) over (partition by c.day, c.index_id) - 1)::int as revisions
      from index_outlook_call c
     where ${where}
     order by c.day, c.index_id, c.entered_at desc, c.id desc
  ) last
  order by last.day, last.index_id desc`;

const toCall = (r: CallRow): OutlookCall => ({
  day: r.day,
  index: r.index_id as OutlookIndex,
  direction: r.direction === 'down' ? 'down' : 'up',
  confidence: Number(r.confidence),
  reason: r.reason,
  enteredAt: new Date(r.entered_at).toISOString(),
  revisions: Number(r.revisions),
});

/**
 * Stores an admin's call for a session. The database stamps the time itself
 * and refuses a call at or after that session's 09:30 New York open, and
 * anyone who is not an admin. A later call for the same index and session
 * replaces the one before it as the call scored; the earlier entry stays.
 */
export async function recordOutlookCall(
  tx: Transaction,
  input: { day: string; reason?: string | null } & OutlookCallInput,
): Promise<{ enteredAt: string }> {
  const call = OutlookCallInput.parse(input);
  try {
    const rows = await tx.execute<{ at: Date | string }>(
      sql`select index_outlook_record_call(${input.day}::date, ${call.index}, ${call.direction},
            ${call.confidence}::smallint, ${input.reason ?? null}) as at`,
    );
    const at = rows[0]?.at;
    if (!at) throw new Error('The call was not stored');
    return { enteredAt: new Date(at).toISOString() };
  } catch (error) {
    const code = pgCode(error);
    if (code === '23514')
      throw new OutlookCallRefused('The 09:30 open has passed: the call was not taken.');
    if (code === '42501') throw new OutlookCallRefused('Only an admin can enter a call.');
    throw error;
  }
}

function pgCode(error: unknown): string | undefined {
  for (let e: unknown = error; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
}

/** The calls that stand for one session (none, one index or both): the last entry of each. */
export async function outlookCallsOn(db: Db, day: string): Promise<OutlookCall[]> {
  const rows = await db.execute<CallRow>(lastEntries(sql`c.day = ${day}::date`));
  return rows.map(toCall);
}

/** One entry of a call, as it was typed; `revisions` counts the entries before it. */
export type OutlookCallEntry = OutlookCall;

export interface OutlookCallsAnswer {
  /** The call that stands per session and index: the last entry before the open. */
  calls: OutlookCall[];
  /** Every entry, oldest first, for the ML host's record. */
  entries: OutlookCallEntry[];
  /** When each frozen snapshot reached the server (reading 12). */
  snapshots: { day: string; snapshot: OutlookSnapshot; receivedAt: string }[];
  /** The sessions whose outcome the server holds, and whether from the rebuilt close. */
  outcomes: { day: string; index: OutlookIndex; rebuiltClose: boolean }[];
}

/** Calls, snapshot arrivals and outcomes for sessions from `from` on: what the ML host keeps in its record. */
export async function outlookCallsSince(db: Db, from: string): Promise<OutlookCallsAnswer> {
  const calls = await db.execute<CallRow>(lastEntries(sql`c.day >= ${from}::date`));
  const entries = await db.execute<CallRow>(
    sql`select ${ENTRY_COLUMNS},
               (row_number() over (partition by c.day, c.index_id order by c.entered_at, c.id) - 1)::int
                 as revisions
          from index_outlook_call c where c.day >= ${from}::date
         order by c.day, c.entered_at, c.id`,
  );
  const snapshots = await db.execute<{ day: string; snapshot: string; received_at: Date | string }>(
    sql`select to_char(day, 'YYYY-MM-DD') as day, snapshot, received_at
          from index_outlook_snapshot where day >= ${from}::date order by day, snapshot`,
  );
  const outcomes = await db.execute<{ day: string; index_id: string; rebuilt_close: boolean }>(
    sql`select to_char(day, 'YYYY-MM-DD') as day, index_id, rebuilt_close
          from index_outlook_outcome where day >= ${from}::date order by day, index_id desc`,
  );
  return {
    calls: calls.map(toCall),
    entries: entries.map(toCall),
    snapshots: snapshots.map((r) => ({
      day: r.day,
      snapshot: r.snapshot as OutlookSnapshot,
      receivedAt: new Date(r.received_at).toISOString(),
    })),
    outcomes: outcomes.map((r) => ({
      day: r.day,
      index: r.index_id as OutlookIndex,
      rebuiltClose: r.rebuilt_close,
    })),
  };
}

// ---------------------------------------------------------------------------
// Frozen snapshots and outcomes (N794, ADR 0215)

/** Why a snapshot or outcome was not stored. */
export class OutlookRefused extends Error {}

/**
 * Stores a snapshot as the ML host froze it, stamped with the server's own
 * arrival time. The first one for a session and snapshot stands: a second is
 * refused, and nothing changes one afterwards.
 */
export async function storeOutlookSnapshot(
  tx: Transaction,
  push: OutlookSnapshotPush,
  receivedAt: Date,
): Promise<{ day: string; snapshot: OutlookSnapshot; receivedAt: string; counts: boolean }> {
  const rows = await tx.execute<{ id: string }>(
    sql`insert into index_outlook_snapshot
          (day, snapshot, received_at, frozen_at, version, code_version, indexes)
        values (${push.day}::date, ${push.snapshot}, ${receivedAt.toISOString()}::timestamptz,
                ${push.frozenAt}::timestamptz, ${push.version}, ${push.codeVersion},
                ${JSON.stringify(push.indexes)}::jsonb)
        on conflict (day, snapshot) do nothing
        returning id`,
  );
  if (rows.length === 0)
    throw new OutlookRefused(
      `The ${push.snapshot} snapshot for ${push.day} is already frozen: the first one stands`,
    );
  const at = receivedAt.toISOString();
  return {
    day: push.day,
    snapshot: push.snapshot,
    receivedAt: at,
    // The label the snapshot is judged by: the pre-close run carries the overnight number alone,
    // the others carry close-to-close, so in time for it means in time at all.
    counts: outlookSnapshotCounts(
      push.day,
      push.snapshot,
      push.snapshot === 'preclose' ? 'co' : 'cc',
      at,
    ),
  };
}

/** The run's fixed subject: one incident from the first run without the store to the next one with it. */
export const OUTLOOK_RUN_SUBJECT = '00000000-0000-4000-8000-00000000c0a4';

/**
 * The producer's rule on the 09:10 run's daily bars (reading 69, N894): it alerts when a run set to
 * read the market store read the companion's own bars, with the run's reason, and says once when a
 * later run is back on the store (or is set to its own bars again).
 */
export async function judgeOutlookBars(
  tx: Transaction,
  userId: string,
  push: OutlookSnapshotPush,
  now = new Date(),
): Promise<string | undefined> {
  if (push.snapshot !== 'preopen') return undefined;
  const own = push.bars?.source === 'lab';
  const judged = await evaluateRules(
    tx,
    {
      userId,
      scope: 'system',
      subjectId: OUTLOOK_RUN_SUBJECT,
      label: 'The 9:10 outlook run',
      link: '/pattern-lab/discovery',
      readings: { outlook_own_bars: own ? '1' : '0' },
      detail: own
        ? `Numbers for ${push.day}. ${push.bars?.reason ?? 'No reason was given.'}`
        : `Numbers for ${push.day}.`,
    },
    'outlook_run',
    now,
    { onlySupplied: true },
  );
  return judged.map((j) => j.band).join(',') || undefined;
}

/**
 * Stores what a session did. An outcome is written once per index; one made
 * from the rebuilt close is replaced by the official one when that arrives.
 */
export async function storeOutlookOutcome(
  tx: Transaction,
  push: OutlookOutcomePush,
  receivedAt: Date,
): Promise<{ day: string; stored: OutlookIndex[]; kept: OutlookIndex[] }> {
  const stored: OutlookIndex[] = [];
  const kept: OutlookIndex[] = [];
  for (const o of push.outcomes) {
    const rows = await tx.execute<{ id: string }>(
      sql`insert into index_outlook_outcome
            (day, index_id, cc, co, oc, rebuilt_close, left_out, code_version, received_at)
          values (${push.day}::date, ${o.index}, ${o.cc}, ${o.co}, ${o.oc}, ${o.rebuiltClose},
                  ${o.leftOut ? JSON.stringify(o.leftOut) : null}::jsonb,
                  ${push.codeVersion}, ${receivedAt.toISOString()}::timestamptz)
          on conflict (day, index_id) do update
            set cc = excluded.cc, co = excluded.co, oc = excluded.oc, rebuilt_close = false,
                left_out = excluded.left_out,
                code_version = excluded.code_version, received_at = excluded.received_at
            where index_outlook_outcome.rebuilt_close and not excluded.rebuilt_close
          returning id`,
    );
    (rows.length > 0 ? stored : kept).push(o.index);
  }
  return { day: push.day, stored, kept };
}

interface SnapshotRow extends Record<string, unknown> {
  day: string;
  snapshot: string;
  received_at: Date | string;
  frozen_at: Date | string;
  version: string;
  code_version: string;
  indexes: unknown;
}

const SNAPSHOT_COLUMNS = sql`to_char(day, 'YYYY-MM-DD') as day, snapshot, received_at, frozen_at, version, code_version, indexes`;

const toSnapshot = (r: SnapshotRow): OutlookStoredSnapshot => ({
  day: r.day,
  snapshot: r.snapshot as OutlookSnapshot,
  receivedAt: new Date(r.received_at).toISOString(),
  frozenAt: new Date(r.frozen_at).toISOString(),
  version: r.version,
  codeVersion: r.code_version,
  indexes: (typeof r.indexes === 'string'
    ? JSON.parse(r.indexes)
    : r.indexes) as OutlookStoredSnapshot['indexes'],
});

/** A session's frozen snapshots: the evening one, the pre-close one, then the pre-open one. */
export async function outlookSnapshotsOn(db: Db, day: string): Promise<OutlookStoredSnapshot[]> {
  const rows = await db.execute<SnapshotRow>(
    sql`select ${SNAPSHOT_COLUMNS} from index_outlook_snapshot where day = ${day}::date
        order by snapshot`,
  );
  return rows.map(toSnapshot);
}

interface OutcomeRow extends Record<string, unknown> {
  day: string;
  index_id: string;
  cc: number;
  co: number | null;
  oc: number | null;
  rebuilt_close: boolean;
  left_out: { members: number; weight: number } | null;
}

const toOutcome = (r: OutcomeRow): OutlookOutcome => ({
  day: r.day,
  index: r.index_id as OutlookIndex,
  cc: Number(r.cc),
  co: r.co === null ? null : Number(r.co),
  oc: r.oc === null ? null : Number(r.oc),
  rebuiltClose: r.rebuilt_close,
  ...(r.left_out ? { leftOut: r.left_out } : {}),
});

/**
 * The first session with a pre-close overnight number, or null: from it on each row of the card
 * and of How it went is released once (owner, 2026-12-23; ADR 0222).
 */
export async function outlookReleasedOnceFrom(db: Db): Promise<string | null> {
  const [row] = await db.execute<{ day: string | null }>(
    sql`select to_char(min(day), 'YYYY-MM-DD') as day
          from index_outlook_snapshot where snapshot = 'preclose'`,
  );
  return row?.day ?? null;
}

export interface OutlookResultDay {
  day: string;
  outcomes: OutlookOutcome[];
  snapshots: OutlookStoredSnapshot[];
  calls: OutlookCall[];
}

/**
 * The session before `day` while its result is not in: its rows stay on the card, under the next
 * session's, until the 16:31 result (owner's review, 2026-12-23). Null once the result is stored,
 * and for a session nothing was frozen for (none will come).
 */
export async function outlookAwaitingResult(
  db: Db,
  day: string,
): Promise<{ day: string; snapshots: OutlookStoredSnapshot[] } | null> {
  const prior = outlookPriorSession(day);
  const [done] = await db.execute(
    sql`select 1 from index_outlook_outcome where day = ${prior}::date limit 1`,
  );
  if (done) return null;
  const snapshots = await outlookSnapshotsOn(db, prior);
  return snapshots.length ? { day: prior, snapshots } : null;
}

/**
 * The last `sessions` finished sessions before `before`, newest first, each with its outcomes,
 * what was frozen for it and the owner's calls: How it went's results matrix (owner,
 * 2026-12-21). Display only.
 */
export async function outlookResultHistory(
  db: Db,
  before: string,
  sessions = 30,
): Promise<OutlookResultDay[]> {
  const rows = await db.execute<OutcomeRow>(
    sql`select to_char(day, 'YYYY-MM-DD') as day, index_id, cc, co, oc, rebuilt_close, left_out
          from index_outlook_outcome
         where day in (select distinct day from index_outlook_outcome
                        where day < ${before}::date order by day desc limit ${sessions})
         order by day desc, index_id desc`,
  );
  const days = [...new Set(rows.map((r) => r.day))];
  const oldest = days.at(-1);
  if (oldest === undefined) return [];
  const snapshots = (
    await db.execute<SnapshotRow>(
      sql`select ${SNAPSHOT_COLUMNS} from index_outlook_snapshot
           where day >= ${oldest}::date and day < ${before}::date order by day, snapshot`,
    )
  ).map(toSnapshot);
  const calls = (
    await db.execute<CallRow>(
      lastEntries(sql`c.day >= ${oldest}::date and c.day < ${before}::date`),
    )
  ).map(toCall);
  return days.map((day) => ({
    day,
    outcomes: rows.filter((r) => r.day === day).map(toOutcome),
    snapshots: snapshots.filter((s) => s.day === day),
    calls: calls.filter((c) => c.day === day),
  }));
}
