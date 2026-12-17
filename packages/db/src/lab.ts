import { LabStatusPush } from '@tm/domain';
import { sql } from 'drizzle-orm';
import type { Database, Transaction } from './client';

/**
 * Pattern Lab (requirements v0.1, N740, ADR 0205): the cloud side. The ML
 * host pushes artifacts outbound (A2); the worker applies them here; the
 * Pattern Lab page reads only what is stored, so it works with the host
 * asleep (A4). Which paired companion is the ML host is one row (`lab_host`,
 * A3): its pushes are accepted, any other computer's are refused.
 */

type Db = Database | Transaction;

/** Refused, with the reason the companion is shown. */
export class LabRefused extends Error {}

/**
 * Applies a status push (in the worker's Core transaction `core`, writing the
 * artifact to the Research Store). The first host to push claims `lab_host`.
 */
export async function applyLabStatus(
  core: Transaction,
  research: Database,
  input: { connectionId: string; source: string; payload: unknown },
): Promise<Record<string, unknown>> {
  const status = LabStatusPush.parse(input.payload);
  const [host] = await core.execute<{ connection_id: string | null }>(
    sql`select connection_id::text from lab_host where id = 1 for update`,
  );
  if (!host || host.connection_id === null) {
    await core.execute(sql`
      insert into lab_host (id, connection_id, chosen_at, chosen_by)
      values (1, ${input.connectionId}::uuid, now(), null)
      on conflict (id) do update set connection_id = excluded.connection_id,
        chosen_at = excluded.chosen_at, chosen_by = null`);
  } else if (host.connection_id !== input.connectionId) {
    throw new LabRefused(
      'Another computer is the ML host. Choose this one in Pattern Lab › Advanced to move the host here.',
    );
  }
  const [row] = await research.execute<{ id: string }>(sql`
    insert into lab_artifact (kind, connection_id, source, made_at, payload)
    values ('status', ${input.connectionId}::uuid, ${input.source}, ${status.madeAt}::timestamptz,
      ${JSON.stringify(status)}::text::jsonb)
    returning id::text`);
  return { artifact: row?.id, madeAt: status.madeAt, claimedHost: !host?.connection_id };
}

export interface LabStatusArtifact {
  id: string;
  source: string;
  madeAt: string;
  receivedAt: string;
  status: LabStatusPush;
}

/** The newest status the host pushed, or undefined before the first. */
export async function latestLabStatus(research: Db): Promise<LabStatusArtifact | undefined> {
  const rows = await research.execute<{
    id: string;
    source: string;
    made_at: Date | string;
    received_at: Date | string;
    payload: unknown;
  }>(sql`
    select id::text, source, made_at, received_at, payload from lab_artifact
     where kind = 'status' order by made_at desc, received_at desc limit 1`);
  const r = rows[0];
  if (!r) return undefined;
  const parsed = LabStatusPush.safeParse(r.payload);
  if (!parsed.success) return undefined;
  return {
    id: r.id,
    source: r.source,
    madeAt: new Date(r.made_at).toISOString(),
    receivedAt: new Date(r.received_at).toISOString(),
    status: parsed.data,
  };
}

/** How many status pushes the cloud holds (the advanced layer shows it). */
export async function labArtifactCount(research: Db): Promise<number> {
  const rows = await research.execute<{ n: number }>(
    sql`select count(*)::int as n from lab_artifact`,
  );
  return rows[0]?.n ?? 0;
}

export interface LabHostCandidate {
  connectionId: string;
  version: string;
  platform: string;
  seenAt: string;
  lastPushAt: string | null;
  /** Whether `lab_host` names this one. */
  chosen: boolean;
}

/**
 * The research producer's paired companions, with which one is the ML host.
 * Read through a SECURITY DEFINER function, as every member's page may ask.
 */
export async function labHostCandidates(
  db: Db,
  producerUserId: string | null,
): Promise<LabHostCandidate[]> {
  if (!producerUserId) return [];
  const rows = await db.execute<{
    connection_id: string;
    version: string;
    platform: string;
    seen_at: Date | string;
    last_push_at: Date | string | null;
    chosen: boolean;
  }>(sql`select * from lab_host_candidates(${producerUserId}::uuid)`);
  return rows.map((r) => ({
    connectionId: r.connection_id,
    version: r.version,
    platform: r.platform,
    seenAt: new Date(r.seen_at).toISOString(),
    lastPushAt: r.last_push_at ? new Date(r.last_push_at).toISOString() : null,
    chosen: r.chosen,
  }));
}

/**
 * Makes one of the producer's paired companions the ML host (§9 M1: the one
 * setting a move to another computer flips). The function refuses a
 * connection that is not the producer's live companion pairing.
 */
export async function chooseLabHost(
  db: Db,
  input: { producerUserId: string; connectionId: string; byUserId: string },
): Promise<void> {
  await db.execute(
    sql`select lab_choose_host(${input.producerUserId}::uuid, ${input.connectionId}::uuid, ${input.byUserId}::uuid)`,
  );
}
