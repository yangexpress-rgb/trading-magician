import { OutlookCallInput, type OutlookCall, type OutlookIndex } from '@tm/domain';
import { sql } from 'drizzle-orm';
import type { Database, Transaction } from './client';

/**
 * Daily index outlook, the owner's pre-open call (ML spec v1.4 §6b, N793,
 * ADR 0214). A call is entered in the app by an admin before the session's
 * 09:30 open and never changed; the ML host asks for the calls and keeps them
 * in its daily record beside the model's predictions.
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
}

const CALL_COLUMNS = sql`to_char(day, 'YYYY-MM-DD') as day, index_id, direction, confidence, reason, entered_at`;

const toCall = (r: CallRow): OutlookCall => ({
  day: r.day,
  index: r.index_id as OutlookIndex,
  direction: r.direction === 'down' ? 'down' : 'up',
  confidence: Number(r.confidence),
  reason: r.reason,
  enteredAt: new Date(r.entered_at).toISOString(),
});

/**
 * Stores an admin's call for a session. The database stamps the time itself
 * and refuses a call at or after that session's 09:30 New York open, a second
 * call for the same index and session, and anyone who is not an admin.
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
    if (code === '23505')
      throw new OutlookCallRefused('A call for this index and session is already entered.');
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

/** The calls entered for one session (none, one index or both). */
export async function outlookCallsOn(db: Db, day: string): Promise<OutlookCall[]> {
  const rows = await db.execute<CallRow>(
    sql`select ${CALL_COLUMNS} from index_outlook_call where day = ${day}::date order by index_id desc`,
  );
  return rows.map(toCall);
}

export interface OutlookCallsAnswer {
  calls: OutlookCall[];
}

/** Every call for sessions from `from` on, oldest first: what the ML host keeps in its record. */
export async function outlookCallsSince(db: Db, from: string): Promise<OutlookCallsAnswer> {
  const rows = await db.execute<CallRow>(
    sql`select ${CALL_COLUMNS} from index_outlook_call where day >= ${from}::date
        order by day, index_id desc`,
  );
  return { calls: rows.map(toCall) };
}
