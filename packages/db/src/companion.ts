import { and, asc, desc, eq, gt, sql } from 'drizzle-orm';
import { SetupReport } from '@tm/domain';
import {
  AgentConnectionError,
  createTokenConnection,
  revokeAgentConnection,
  type AgentConnectionSummary,
} from './agents';
import type { Database, Transaction } from './client';
import { recordSetupChange, recordSetupRuns, studioChanges } from './setup';
import { recordAudit } from './audit';
import {
  agentConnections,
  groupMembershipHeld,
  groupMembershipPeriod,
  instruments,
  researchCompanions,
} from './schema';

/**
 * The Local Companion's pairing and status (storage separation S2, ADR 0116).
 * A companion pairs to one person's account with an agent connection of scope
 * `research_sync`: the same tokens, hashing, revoking and audit as AI agents,
 * but the token reaches only the companion API. The cloud never waits on a
 * companion; it only reads when one was last seen.
 */

/** The agent profile id a companion pairing is made under. */
export const COMPANION_PROFILE_ID = 'local-companion';
export const COMPANION_CONNECTION_NAME = 'Local research companion';
/** A companion not seen for this long counts as offline (A4's 48 hours). */
export const COMPANION_OFFLINE_AFTER_MS = 48 * 3_600_000;

/** What research pages say while research runs locally and no companion is connected. */
export const RESEARCH_COMPANION_PAUSED =
  "Local research storage isn't connected — ML training and pattern mining are paused. Trading is unaffected.";

/** Where research jobs run: in the cloud (S1) or on a paired companion (S2). */
export type ResearchMode = 'cloud' | 'companion';

export type ResearchStorageStatus =
  { mode: 'cloud' } | { mode: 'companion'; connected: boolean; seenAt: string | null };

export interface CompanionSummary {
  connection: AgentConnectionSummary;
  version: string | null;
  platform: string | null;
  seenAt: string | null;
  lastPushAt: string | null;
  lastPushKind: string | null;
}

/** Pairs a new companion: the token is returned here, once, and never again. */
export async function pairCompanion(
  tx: Transaction,
  userId: string,
  now = new Date(),
): Promise<{ connection: AgentConnectionSummary; token: string }> {
  return createTokenConnection(
    tx,
    userId,
    {
      profileId: COMPANION_PROFILE_ID,
      name: COMPANION_CONNECTION_NAME,
      scope: 'research_sync',
      expiry: 'none',
    },
    now,
  );
}

/** Unpairs a companion: its token stops working at once. */
export async function unpairCompanion(
  tx: Transaction,
  userId: string,
  connectionId: string,
): Promise<AgentConnectionSummary> {
  const [row] = await tx
    .select({ scope: agentConnections.scope })
    .from(agentConnections)
    .where(eq(agentConnections.id, connectionId));
  if (row?.scope !== 'research_sync') throw new Error('Not a companion pairing');
  return revokeAgentConnection(tx, userId, connectionId);
}

/** The longest name a person can give a paired computer. */
export const COMPANION_NAME_MAX = 40;

/** Names the computer a pairing is for, so the list says which is which (N809). */
export async function renameCompanion(
  tx: Transaction,
  userId: string,
  connectionId: string,
  name: string,
): Promise<void> {
  const clean = name.trim().replace(/\s+/g, ' ').slice(0, COMPANION_NAME_MAX);
  if (!clean) throw new AgentConnectionError('bad_request', 'Give the computer a name');
  const [row] = await tx
    .update(agentConnections)
    .set({ name: clean })
    .where(
      and(
        eq(agentConnections.id, connectionId),
        eq(agentConnections.userId, userId),
        eq(agentConnections.scope, 'research_sync'),
      ),
    )
    .returning({ id: agentConnections.id });
  if (!row) throw new AgentConnectionError('not_found', 'Connection not found');
  await recordAudit(tx, {
    userId,
    actorType: 'user',
    action: 'agent_connection.renamed',
    resourceType: 'agent_connection',
    resourceId: row.id,
    context: { name: clean },
  });
}

/** The person's companion pairings, newest first, with what each last reported. */
export async function listCompanions(tx: Transaction): Promise<CompanionSummary[]> {
  const rows = await tx
    .select({ c: agentConnections, r: researchCompanions })
    .from(agentConnections)
    .leftJoin(researchCompanions, eq(researchCompanions.connectionId, agentConnections.id))
    .where(eq(agentConnections.scope, 'research_sync'))
    .orderBy(desc(agentConnections.createdAt), desc(agentConnections.id));
  const now = new Date();
  return rows.map(({ c, r }) => ({
    connection: {
      id: c.id,
      profileId: c.profileId,
      name: c.name,
      authMethod: c.authMethod,
      scope: c.scope,
      tokenHint: c.tokenHint,
      createdAt: c.createdAt.toISOString(),
      expiresAt: c.expiresAt?.toISOString() ?? null,
      lastUsedAt: c.lastUsedAt?.toISOString() ?? null,
      revokedAt: c.revokedAt?.toISOString() ?? null,
      status: c.revokedAt ? 'revoked' : c.expiresAt && c.expiresAt <= now ? 'expired' : 'active',
    },
    version: r?.version ?? null,
    platform: r?.platform ?? null,
    seenAt: r?.seenAt.toISOString() ?? null,
    lastPushAt: r?.lastPushAt?.toISOString() ?? null,
    lastPushKind: r?.lastPushKind ?? null,
  }));
}

const clip = (s: string) => s.trim().slice(0, 40) || 'unknown';

/** A companion's hello: records its version and platform and that it was seen now. */
export async function companionHello(
  tx: Transaction,
  who: { connectionId: string; userId: string },
  input: {
    version: string;
    platform: string;
    commit?: string | undefined;
    /** N909: Patterns › Setup's report (SetupReport), checked by the caller; older companions leave it out. */
    setup?: unknown;
  },
): Promise<{ seenAt: string }> {
  // N817: the code commit it runs, when it says (older companions don't).
  const commit = input.commit?.trim().slice(0, 64) || null;
  // N909: a hello without a report keeps the last one, so an older companion's page stays as it was.
  const setup = input.setup === undefined ? {} : { setup: input.setup, setupAt: sql`now()` };
  // N911: what the last report said, to see what changed since (a restart, a switch).
  const report = input.setup === undefined ? null : SetupReport.safeParse(input.setup);
  const [before] = report?.success
    ? await tx
        .select({ commit: researchCompanions.commit, setup: researchCompanions.setup })
        .from(researchCompanions)
        .where(eq(researchCompanions.connectionId, who.connectionId))
    : [];
  const [row] = await tx
    .insert(researchCompanions)
    .values({
      connectionId: who.connectionId,
      userId: who.userId,
      version: clip(input.version),
      platform: clip(input.platform),
      commit,
      seenAt: sql`now()`,
      ...setup,
    })
    .onConflictDoUpdate({
      target: researchCompanions.connectionId,
      set: {
        version: clip(input.version),
        platform: clip(input.platform),
        ...(input.commit !== undefined ? { commit } : {}),
        seenAt: sql`now()`,
        ...setup,
      },
    })
    .returning({ seenAt: researchCompanions.seenAt });
  if (!row) throw new Error('companion hello failed');
  if (report?.success) {
    const now = row.seenAt;
    await recordSetupRuns(
      tx,
      'studio',
      report.data.jobs.flatMap((j) => {
        const list = [...(j.recent ?? [])];
        if (j.start && !list.some((r) => r.start === j.start))
          list.unshift({
            start: j.start,
            end: j.end,
            ok: j.running ? null : j.ok,
            result: j.result,
          });
        return list.map((r) => ({ ...r, jobId: j.id }));
      }),
    );
    if (before) {
      const was = before.setup ? SetupReport.safeParse(before.setup) : null;
      for (const c of studioChanges(
        { commit: before.commit, report: was?.success ? was.data : null },
        { commit: commit ?? before.commit, report: report.data },
        now,
      ))
        await recordSetupChange(tx, c);
    }
  }
  return { seenAt: row.seenAt.toISOString() };
}

/** Records that a companion delivered a Frozen Output (`kind` names what). */
export async function recordCompanionPush(
  tx: Transaction,
  connectionId: string,
  kind: string,
): Promise<void> {
  await tx
    .update(researchCompanions)
    .set({ lastPushAt: sql`now()`, lastPushKind: kind.slice(0, 40), seenAt: sql`now()` })
    .where(eq(researchCompanions.connectionId, connectionId));
}

/**
 * Whether research storage is connected. In cloud mode research runs in the
 * cloud and is always available. In companion mode it is connected while the
 * producer's companion (the platform admin's, by default) was seen within 48
 * hours. Any member may ask: only one timestamp is read.
 */
export async function researchStorageStatus(
  db: Database | Transaction,
  options: { mode: ResearchMode; producerUserId: string | null; now?: Date },
): Promise<ResearchStorageStatus> {
  if (options.mode === 'cloud') return { mode: 'cloud' };
  if (!options.producerUserId) return { mode: 'companion', connected: false, seenAt: null };
  const rows = await db.execute<{ seen_at: Date | string | null }>(
    sql`select research_companion_seen_at(${options.producerUserId}::uuid) as seen_at`,
  );
  const raw = rows[0]?.seen_at ?? null;
  const seenAt = raw === null ? null : new Date(raw);
  const now = options.now ?? new Date();
  return {
    mode: 'companion',
    connected: seenAt !== null && now.getTime() - seenAt.getTime() < COMPANION_OFFLINE_AFTER_MS,
    seenAt: seenAt?.toISOString() ?? null,
  };
}

/** One page of instruments for a companion (read-only reference data), in id order. */
export async function companionInstruments(
  tx: Transaction,
  options: { after?: string | undefined; limit: number },
): Promise<
  {
    id: string;
    symbol: string;
    assetClass: string;
    kind: string;
    displayName: string;
    venue: string;
    currency: string;
  }[]
> {
  const rows = await tx
    .select({
      id: instruments.id,
      symbol: instruments.symbol,
      assetClass: instruments.assetClass,
      kind: instruments.kind,
      displayName: instruments.displayName,
      venue: instruments.venue,
      currency: instruments.currency,
    })
    .from(instruments)
    .where(
      and(
        eq(instruments.isDemo, false),
        options.after ? gt(instruments.id, options.after) : undefined,
      ),
    )
    .orderBy(asc(instruments.id))
    .limit(options.limit);
  return rows;
}

export interface CompanionMembershipPeriod {
  groupId: string;
  symbol: string;
  instrumentId: string | null;
  fromDate: string;
  toDate: string | null;
}

/**
 * Point-in-time group membership (ADR 0112), every period, for the Mac Studio. `corrected` is the
 * list as it is stored, which the market store reads. `held` is that list with the periods N880
 * corrected as they were before, which Pattern Lab and the index outlook keep until the owner
 * adopts the corrected list.
 */
export async function companionMembership(
  tx: Transaction,
  list: 'corrected' | 'held',
): Promise<CompanionMembershipPeriod[]> {
  const p = groupMembershipPeriod;
  const h = groupMembershipHeld;
  const stored = await tx
    .select({
      groupId: p.groupId,
      symbol: p.symbol,
      instrumentId: p.instrumentId,
      fromDate: p.fromDate,
      toDate: p.toDate,
    })
    .from(p)
    .orderBy(asc(p.groupId), asc(p.symbol), asc(p.fromDate));
  if (list === 'corrected') return stored;
  const key = (r: { groupId: string; symbol: string; fromDate: string }) =>
    `${r.groupId}|${r.symbol}|${r.fromDate}`;
  const held = await tx.select().from(h);
  const replaced = new Set(held.map(key));
  return [
    ...stored.filter((r) => !replaced.has(key(r))),
    ...held.filter((r) => r.served).map(({ served: _, ...r }) => r),
  ].sort((a, b) => (key(a) < key(b) ? -1 : 1));
}
