import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { recordAudit } from './audit';
import type { Database, Transaction } from './client';
import { brokerSends, liveDeployHolds, liveSwitch, tradingAccounts } from './schema';

/**
 * N962 (ADR 0245, v5 decision 8): live accounts are held after the live
 * service starts on new code. The hold ends when the simulator check has
 * passed on that code and, in the first 20 trading days of live, the owner
 * has released it with his password; after that, the check alone ends it.
 *
 * The simulator check: since the hold began, at least one TradeStation SIM
 * order was sent and linked, and no SIM send is waiting on a lost answer.
 */

/** Trading days of live orders after which the owner's tap is no longer needed. */
export const OWNER_RELEASE_DAYS = 20;

/** The live service opens its commit's hold once when it starts; a restart on the same code keeps it. */
export async function openDeployHold(db: Database, commit: string, now: Date): Promise<void> {
  await db
    .insert(liveDeployHolds)
    .values({ commit: commit.slice(0, 64), startedAt: now })
    .onConflictDoNothing();
}

export interface DeployHoldState {
  commit: string;
  startedAt: Date;
  simChecked: boolean;
  needsOwner: boolean;
  released: boolean;
  /** Whether live orders wait. */
  held: boolean;
  /** Why they wait, in words; undefined when they don't. */
  reason?: string | undefined;
}

/** The hold for this commit as the run's owner sees it; undefined when there is none. */
export async function deployHoldState(
  tx: Transaction,
  commit: string | undefined,
): Promise<DeployHoldState | undefined> {
  const [hold] = commit
    ? await tx.select().from(liveDeployHolds).where(eq(liveDeployHolds.commit, commit))
    : await tx.select().from(liveDeployHolds).orderBy(desc(liveDeployHolds.startedAt)).limit(1);
  if (!hold) return undefined;
  const sim = and(eq(tradingAccounts.id, brokerSends.accountId), eq(tradingAccounts.mode, 'paper'));
  const [row] = await tx
    .select({
      linked: sql<number>`count(*) filter (where ${brokerSends.state} = 'sent')::int`,
      waiting: sql<number>`count(*) filter (where ${brokerSends.state} = 'sending'
        and ${brokerSends.createdAt} < now() - interval '2 minutes')::int`,
    })
    .from(brokerSends)
    .innerJoin(tradingAccounts, sim)
    .where(gte(brokerSends.createdAt, hold.startedAt));
  const simChecked = (row?.linked ?? 0) > 0 && (row?.waiting ?? 0) === 0;
  const [days] = await tx
    .select({
      n: sql<number>`count(distinct (${brokerSends.createdAt} at time zone 'America/New_York')::date)::int`,
    })
    .from(brokerSends)
    .innerJoin(tradingAccounts, eq(tradingAccounts.id, brokerSends.accountId))
    .where(and(eq(tradingAccounts.mode, 'live'), eq(brokerSends.state, 'sent')));
  const needsOwner = (days?.n ?? 0) < OWNER_RELEASE_DAYS;
  const released = hold.releasedAt !== null;
  const held = !simChecked || (needsOwner && !released);
  const reason = !held
    ? undefined
    : !simChecked
      ? 'Live orders are held after new code until a TradeStation simulator order has gone through on it'
      : 'Live orders are held after new code until you release them in Settings';
  return {
    commit: hold.commit,
    startedAt: hold.startedAt,
    simChecked,
    needsOwner,
    released,
    held,
    reason,
  };
}

/** The owner releases the newest hold (the password is checked by the caller). */
export async function releaseDeployHold(
  tx: Transaction,
  input: { userId: string; commit: string; now: Date },
): Promise<void> {
  const [row] = await tx
    .update(liveDeployHolds)
    .set({ releasedAt: input.now, releasedBy: input.userId })
    .where(eq(liveDeployHolds.commit, input.commit))
    .returning({ commit: liveDeployHolds.commit });
  if (!row) return;
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: 'live.deploy_hold_released',
    resourceType: 'live_deploy_hold',
    context: { commit: input.commit },
  });
}

/**
 * N962 (v5 decision 10): the live service records the switch at start. When it
 * has gone from off to on, the time is kept: live runs started or resumed
 * before it stay held until the owner resumes them with his password.
 */
export async function recordLiveSwitch(db: Database, enabled: boolean, now: Date): Promise<void> {
  await db
    .insert(liveSwitch)
    .values({ id: 1, enabled, changedAt: now })
    .onConflictDoUpdate({
      target: liveSwitch.id,
      set: {
        enabled,
        changedAt: sql`case when ${liveSwitch.enabled} = ${enabled} then ${liveSwitch.changedAt} else ${now.toISOString()}::timestamptz end`,
      },
    });
}

/** When the live switch was last turned on, or undefined while it is off. */
export async function liveSwitchOnSince(tx: Transaction): Promise<Date | undefined> {
  const [row] = await tx.select().from(liveSwitch).where(eq(liveSwitch.id, 1));
  return row?.enabled ? row.changedAt : undefined;
}
