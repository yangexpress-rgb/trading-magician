import type { RunSurfaceDetail } from '@tm/domain';
import { eq } from 'drizzle-orm';
import type { Database, Transaction } from './client';
import { auditEvents, strategies, strategyRuntimes, users } from './schema';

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
  const strategyCode = await strategyCodeOf(tx, event);
  const context = event.context ?? {};
  await tx.insert(auditEvents).values({
    userId: event.userId,
    actorType: event.actorType,
    action: event.action,
    resourceType: event.resourceType,
    resourceId: event.resourceId ?? null,
    beforeRef: event.beforeRef ?? null,
    afterRef: event.afterRef ?? null,
    context: strategyCode && !('strategyCode' in context) ? { ...context, strategyCode } : context,
  });
}

/**
 * N684: an entry about a strategy or one of its runs keeps the strategy's own S
 * number ("S00120-AD") under `context.strategyCode`, so the Audit log can be
 * searched by the code people use. An identifier only (§16.2): the name is read
 * when shown, so a purge leaves none behind. Null when the strategy has no
 * number yet or the entry names no strategy.
 */
async function strategyCodeOf(tx: Transaction, event: AuditInput): Promise<string | null> {
  if (!event.resourceId) return null;
  if (event.resourceType === 'strategy') {
    const [row] = await tx
      .select({ code: strategies.labNumber })
      .from(strategies)
      .where(eq(strategies.id, event.resourceId));
    return row?.code ?? null;
  }
  if (event.resourceType === 'strategy_runtime') {
    const [row] = await tx
      .select({ code: strategies.labNumber })
      .from(strategyRuntimes)
      .innerJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
      .where(eq(strategyRuntimes.id, event.resourceId));
    return row?.code ?? null;
  }
  return null;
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
