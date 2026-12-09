import type { RunSurfaceDetail } from '@tm/domain';
import { eq } from 'drizzle-orm';
import type { Database, Transaction } from './client';
import { auditEvents, users } from './schema';

export interface AuditInput {
  userId: string;
  actorType: 'user' | 'system';
  action: string;
  resourceType: string;
  resourceId?: string;
  beforeRef?: string;
  afterRef?: string;
  /** Must not contain secrets or personal data beyond identifiers (§16.2). */
  context?: Record<string, unknown>;
}

export async function recordAudit(tx: Transaction, event: AuditInput): Promise<void> {
  await tx.insert(auditEvents).values({
    userId: event.userId,
    actorType: event.actorType,
    action: event.action,
    resourceType: event.resourceType,
    resourceId: event.resourceId ?? null,
    beforeRef: event.beforeRef ?? null,
    afterRef: event.afterRef ?? null,
    context: event.context ?? {},
  });
}

export interface OperatorAuditInput {
  action: string;
  resourceType: string;
  resourceId?: string;
  /** Must not contain secrets, codes or personal data (§16.2). */
  context?: Record<string, unknown>;
}

/**
 * Records an operator action that belongs to no workspace, such as minting an
 * invite code (deviation D6). The row has no user and is always a system
 * event; only the owner connection may write it (migration 0049).
 */
export async function recordOperatorAudit(
  db: Database | Transaction,
  event: OperatorAuditInput,
): Promise<void> {
  await db.insert(auditEvents).values({
    userId: null,
    actorType: 'system',
    action: event.action,
    resourceType: event.resourceType,
    resourceId: event.resourceId ?? null,
    context: event.context ?? {},
  });
}

/**
 * Who started a run action and through what (N672, ADR 0186), as kept under
 * `context.actor`: the signed-in person's id and member ID (identifiers only,
 * §16.2; the name is read when shown, so a purge leaves none behind), and the
 * surface of the request. The record's own `occurred_at` is the time.
 */
export interface ActorRecord {
  id: string;
  code: string | null;
  surface?: RunSurfaceDetail['surface'];
  device?: RunSurfaceDetail['device'];
  client?: string;
}

export async function personActor(
  tx: Transaction,
  userId: string,
  via: RunSurfaceDetail | undefined,
): Promise<ActorRecord> {
  const [row] = await tx.select({ code: users.memberCode }).from(users).where(eq(users.id, userId));
  const code = row?.code || null;
  return via
    ? { id: userId, code, surface: via.surface, device: via.device, client: via.client }
    : { id: userId, code };
}

/** The actor kept on a record, or null when it holds none (records before N672). */
export function actorOf(context: Record<string, unknown> | null | undefined): ActorRecord | null {
  const a = context?.actor;
  if (!a || typeof a !== 'object') return null;
  const r = a as Record<string, unknown>;
  if (typeof r.id !== 'string') return null;
  return {
    id: r.id,
    code: typeof r.code === 'string' ? r.code : null,
    ...(typeof r.surface === 'string' ? { surface: r.surface as RunSurfaceDetail['surface'] } : {}),
    ...(typeof r.device === 'string' ? { device: r.device as RunSurfaceDetail['device'] } : {}),
    ...(typeof r.client === 'string' ? { client: r.client } : {}),
  };
}
