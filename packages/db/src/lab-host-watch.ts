import {
  formatDateTime,
  nextHostRun,
  NYSE_ZONE,
  watchedRun,
  type HostRun,
  type RuleBand,
} from '@tm/domain';
import { and, eq, isNull } from 'drizzle-orm';
import { evaluateRules } from './alert-rules';
import type { Database, Transaction } from './client';
import { COMPANION_CONNECTION_NAME } from './companion';
import { sharedFeedOwner } from './feed-sharing';
import {
  agentConnections,
  alertRules,
  executionIncidents,
  labHost,
  researchCompanions,
} from './schema';
import { withTenant } from './tenant';

/**
 * The silent-host alert (N810): the ML host makes the index outlook, and when it is off or
 * nobody has logged in after a restart, nothing else does. From 30 minutes before each
 * scheduled run of a trading day the admin's rule judges how long the host has not contacted
 * the app. It opens one incident with one notification, and says once when the host is back.
 */

/** The host's fixed subject: the role, not the computer, so moving the host ends an outage. */
export const LAB_HOST_SUBJECT = '00000000-0000-4000-8000-00000000c0a2';

const RUN_WORDS: Record<HostRun, string> = {
  preopen: 'pre-open outlook',
  preclose: 'overnight outlook',
  outcome: 'outcome run',
};

const nyTime = (instant: string | Date) =>
  formatDateTime(
    instant,
    { timeZone: NYSE_ZONE, locale: 'en-US' },
    { dateStyle: 'medium', timeStyle: 'short' },
  );

export interface HostWatchResult {
  /** Minutes since the host last contacted the app. */
  silentMin: number;
  band: RuleBand | 'skipped' | undefined;
}

/** One look at the ML host; undefined when it is not judged now. */
export async function checkLabHost(
  core: Database,
  now: Date,
): Promise<HostWatchResult | undefined> {
  const owner = await core.transaction((tx) => sharedFeedOwner(tx));
  if (!owner) return undefined;
  return withTenant(core, { userId: owner }, async (tx) => {
    const due = watchedRun(now);
    if (!due) {
      // Between runs only an outage already reported is followed, to say when it ends.
      const [open] = await tx
        .select({ id: executionIncidents.id })
        .from(executionIncidents)
        .innerJoin(alertRules, eq(alertRules.id, executionIncidents.ruleId))
        .where(and(eq(alertRules.key, 'ml_host_silent'), isNull(executionIncidents.resolvedAt)))
        .limit(1);
      if (!open) return undefined;
    }
    const [host] = await tx
      .select({
        name: agentConnections.name,
        // Set by every call the companion makes, at most once a minute.
        usedAt: agentConnections.lastUsedAt,
        seenAt: researchCompanions.seenAt,
      })
      .from(labHost)
      .innerJoin(agentConnections, eq(agentConnections.id, labHost.connectionId))
      .leftJoin(researchCompanions, eq(researchCompanions.connectionId, agentConnections.id))
      .where(eq(labHost.id, 1));
    const last = Math.max(host?.usedAt?.getTime() ?? 0, host?.seenAt?.getTime() ?? 0);
    if (!host || last === 0) return undefined;
    const silentMin = Math.max(0, (now.getTime() - last) / 60_000);
    const run = due ?? nextHostRun(now);
    const [judged] = await evaluateRules(
      tx,
      {
        userId: owner,
        scope: 'system',
        subjectId: LAB_HOST_SUBJECT,
        label:
          host.name === COMPANION_CONNECTION_NAME ? 'The ML host' : `The ML host (${host.name})`,
        link: '/pattern-lab/discovery',
        readings: { ml_host_silent_min: silentMin.toFixed(2) },
        detail:
          `Last contact ${nyTime(new Date(last))}. ` +
          `${due ? 'Scheduled run' : 'Next scheduled run'}: ${RUN_WORDS[run.run]}, ${nyTime(run.at)}.`,
      },
      'lab_host',
      now,
    );
    return { silentMin, band: judged?.band };
  });
}

/**
 * N961 (ADR 0244): minutes since the ML host (the Mac Studio) last contacted
 * the app, for the live Studio-freshness guard; undefined when no host is set.
 */
export async function labHostSilentMin(tx: Transaction, now: Date): Promise<number | undefined> {
  const [host] = await tx
    .select({ usedAt: agentConnections.lastUsedAt, seenAt: researchCompanions.seenAt })
    .from(labHost)
    .innerJoin(agentConnections, eq(agentConnections.id, labHost.connectionId))
    .leftJoin(researchCompanions, eq(researchCompanions.connectionId, agentConnections.id))
    .where(eq(labHost.id, 1));
  const last = Math.max(host?.usedAt?.getTime() ?? 0, host?.seenAt?.getTime() ?? 0);
  if (!host || last === 0) return undefined;
  return Math.max(0, (now.getTime() - last) / 60_000);
}
