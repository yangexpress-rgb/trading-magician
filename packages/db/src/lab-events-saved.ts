import type {
  LabEventForwardRow} from '@tm/domain';
import {
  LAB_EVENT_LOCKBOX_MIN,
  LabEventLockboxResult,
  LabEventUpdatePush,
  LabSavedEventDefinition,
  LabSavedEventTask,
} from '@tm/domain';
import { sql } from 'drizzle-orm';
import type { Database, Transaction } from './client';
import { LabRefused } from './lab';

/**
 * Saved events of "After an event I choose" (design v3 §6 and §7, step 4, N974, ADR 0248): the
 * save, the lockbox opening once per family, and the forward record. The database stamps the
 * times and refuses changes; only the ML host answers.
 */

type Db = Database | Transaction;

const iso = (x: Date | string) => new Date(x).toISOString();

/** Saves a finished event run's event, once (admins only; the database checks again). */
export async function saveLabEvent(
  tx: Transaction,
  input: { runId: string; family: string; definition: LabSavedEventDefinition; engine: string },
): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    select lab_save_event(${input.runId}::uuid, ${input.family},
      ${JSON.stringify(LabSavedEventDefinition.parse(input.definition))}::text::jsonb,
      ${input.engine})::text as id`);
  const id = rows[0]?.id;
  if (!id) throw new Error('The event could not be saved');
  return id;
}

/** Opens the lockbox for a saved event's family, once, when it holds enough events. */
export async function openLabEventLockbox(tx: Transaction, savedEventId: string): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`
    select lab_open_event_lockbox(${savedEventId}::uuid, ${LAB_EVENT_LOCKBOX_MIN})::text as id`);
  const id = rows[0]?.id;
  if (!id) throw new Error('The lockbox could not be opened');
  return id;
}

export interface LabSavedEventView {
  id: string;
  savedAt: string;
  engine: string;
  family: string;
  definition: LabSavedEventDefinition;
  /** The lockbox's latest count, or null before the ML host has counted. */
  lockboxCount: { events: number; at: string } | null;
  /** The family's lockbox opening, whichever saved event opened it. */
  opening: {
    savedEventId: string;
    openedAt: string;
    events: number;
    status: 'requested' | 'done' | 'failed';
    result: LabEventLockboxResult | null;
    error: string | null;
  } | null;
  /** Event lockbox openings so far, every family. */
  openings: number;
  /** The forward record: each event's latest line, and the passes. */
  forward: {
    rows: (LabEventForwardRow & { engine: string; at: string })[];
    lastPass: { at: string; from: string; to: string; engine: string } | null;
  };
}

async function latestCount(db: Db, savedEventId: string) {
  const [c] = await db.execute<{ events: number; made_at: Date | string }>(sql`
    select events, made_at from lab_event_lockbox_count
     where saved_event_id = ${savedEventId}::uuid order by made_at desc limit 1`);
  return c ? { events: c.events, at: iso(c.made_at) } : null;
}

async function forwardOf(db: Db, savedEventId: string) {
  const rows = await db.execute<{
    symbol: string;
    day: string;
    kind: 'seen' | 'outcome' | 'gone';
    move: number | null;
    engine: string;
    made_at: Date | string;
  }>(sql`
    select distinct on (symbol, day) symbol, day, kind, move, engine, made_at
      from lab_event_forward where saved_event_id = ${savedEventId}::uuid
     order by symbol, day, made_at desc, received_at desc`);
  return rows
    .map((r) => ({
      symbol: r.symbol,
      day: r.day,
      kind: r.kind,
      move: r.move,
      engine: r.engine,
      at: iso(r.made_at),
    }))
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.symbol < b.symbol ? -1 : 1));
}

/** A run's saved event, with its lockbox and forward record; undefined when not saved. */
export async function labSavedEventOf(
  db: Db,
  runId: string,
): Promise<LabSavedEventView | undefined> {
  const [s] = await db.execute<{
    id: string;
    saved_at: Date | string;
    engine: string;
    family: string;
    definition: unknown;
  }>(sql`
    select id::text, saved_at, engine, family, definition from lab_saved_event
     where run_id = ${runId}::uuid`);
  if (!s) return undefined;
  const definition = LabSavedEventDefinition.safeParse(s.definition);
  if (!definition.success) return undefined;
  const [o] = await db.execute<{
    saved_event_id: string;
    opened_at: Date | string;
    events: number;
    status: 'requested' | 'done' | 'failed';
    result: unknown;
    error: string | null;
  }>(sql`
    select saved_event_id::text, opened_at, events, status, result, error from lab_event_lockbox
     where md5(family) = md5(${s.family})`);
  const [n] = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from lab_event_lockbox`,
  );
  const [p] = await db.execute<{
    made_at: Date | string;
    from_day: string;
    to_day: string;
    engine: string;
  }>(sql`
    select made_at, from_day, to_day, engine from lab_event_forward_pass
     where saved_event_id = ${s.id}::uuid order by made_at desc limit 1`);
  return {
    id: s.id,
    savedAt: iso(s.saved_at),
    engine: s.engine,
    family: s.family,
    definition: definition.data,
    lockboxCount: await latestCount(db, s.id),
    opening: o
      ? {
          savedEventId: o.saved_event_id,
          openedAt: iso(o.opened_at),
          events: o.events,
          status: o.status,
          result: o.result ? (LabEventLockboxResult.safeParse(o.result).data ?? null) : null,
          error: o.error,
        }
      : null,
    openings: n?.n ?? 0,
    forward: {
      rows: await forwardOf(db, s.id),
      lastPass: p ? { at: iso(p.made_at), from: p.from_day, to: p.to_day, engine: p.engine } : null,
    },
  };
}

/** Every saved event, with what the ML host owes for it (fetch kind `lab_runs`, `events`). */
export async function labSavedEventTasks(db: Db): Promise<LabSavedEventTask[]> {
  const saved = await db.execute<{
    id: string;
    run_id: string;
    run_no: number;
    engine: string;
    saved_at: Date | string;
    definition: unknown;
  }>(sql`
    select s.id::text, s.run_id::text, r.run_no, s.engine, s.saved_at, s.definition
      from lab_saved_event s join lab_run r on r.id = s.run_id order by s.saved_at limit 50`);
  const out: LabSavedEventTask[] = [];
  for (const s of saved) {
    const [o] = await db.execute<{ id: string }>(sql`
      select id::text from lab_event_lockbox
       where saved_event_id = ${s.id}::uuid and status = 'requested'`);
    const [p] = await db.execute<{ made_at: Date | string }>(sql`
      select made_at from lab_event_forward_pass
       where saved_event_id = ${s.id}::uuid order by made_at desc limit 1`);
    const task = LabSavedEventTask.safeParse({
      id: s.id,
      runId: s.run_id,
      runNo: s.run_no,
      engine: s.engine,
      savedAt: iso(s.saved_at),
      definition: s.definition,
      lockboxCount: await latestCount(db, s.id),
      opening: o ? { id: o.id } : null,
      forward: {
        at: p ? iso(p.made_at) : null,
        events: (await forwardOf(db, s.id)).map(({ symbol, day, kind, move }) => ({
          symbol,
          day,
          kind,
          move,
        })),
      },
    });
    if (task.success) out.push(task.data);
  }
  return out;
}

/** The ML host's answer for a saved event, kept as sent (only the host may send it). */
export async function applyLabEventUpdate(
  core: Transaction,
  input: { connectionId: string; payload: unknown },
): Promise<Record<string, unknown>> {
  const push = LabEventUpdatePush.parse(input.payload);
  const [host] = await core.execute<{ connection_id: string | null }>(
    sql`select connection_id::text from lab_host where id = 1`,
  );
  if (!host || host.connection_id !== input.connectionId)
    throw new LabRefused('Only the ML host can answer for a saved event.');
  const [saved] = await core.execute<{ id: string }>(
    sql`select id::text from lab_saved_event where id = ${push.savedEventId}::uuid`,
  );
  if (!saved) throw new LabRefused('That saved event does not exist.');
  const u = push.update;
  if (u.kind === 'lockbox_count') {
    await core.execute(sql`
      insert into lab_event_lockbox_count (saved_event_id, events, apart, years, engine, made_at)
      values (${push.savedEventId}::uuid, ${u.events}, ${u.apart}, ${u.years}, ${push.engine},
        ${push.madeAt}::timestamptz)`);
    return { savedEventId: push.savedEventId, lockboxEvents: u.events };
  }
  if (u.kind === 'lockbox_result') {
    const [row] = await core.execute<{ status: string }>(sql`
      select status from lab_event_lockbox
       where id = ${u.openingId}::uuid and saved_event_id = ${push.savedEventId}::uuid for update`);
    if (!row) throw new LabRefused('That lockbox opening does not exist.');
    if (row.status !== 'requested') return { openingId: u.openingId, ignored: true };
    await core.execute(sql`
      update lab_event_lockbox set
        status = ${u.result ? 'done' : 'failed'},
        result = ${u.result ? JSON.stringify(u.result) : null}::text::jsonb,
        error = ${u.error}, done_at = ${push.madeAt}::timestamptz
      where id = ${u.openingId}::uuid`);
    return { openingId: u.openingId, status: u.result ? 'done' : 'failed' };
  }
  for (const r of u.rows)
    await core.execute(sql`
      insert into lab_event_forward (saved_event_id, symbol, day, kind, move, engine, made_at)
      values (${push.savedEventId}::uuid, ${r.symbol}, ${r.day}, ${r.kind}, ${r.move},
        ${push.engine}, ${push.madeAt}::timestamptz)`);
  await core.execute(sql`
    insert into lab_event_forward_pass (saved_event_id, from_day, to_day, rows, engine, made_at)
    values (${push.savedEventId}::uuid, ${u.from}, ${u.to}, ${u.rows.length}, ${push.engine},
      ${push.madeAt}::timestamptz)`);
  return { savedEventId: push.savedEventId, forward: u.rows.length };
}
