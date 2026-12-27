import {
  MarketStoreCoveragePush,
  SetupReport,
  type MarketStoreCoveragePush as CoveragePush,
} from '@tm/domain';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Transaction } from './client';
import {
  agentConnections,
  alertRules,
  executionIncidents,
  labHost,
  marketStoreCoverage,
  researchCompanions,
  serviceHeartbeats,
} from './schema';

/**
 * What Patterns › Setup reads from the app's database (N909, spec patterns_setup_tab_spec_v1): the
 * Studio's last check-in and the report it carried, the market store's newest coverage summary,
 * the outlook record's runs, the worker's heartbeat and the open alerts. Read as the signed-in
 * admin, who owns every one of these rows. Pattern Lab's status comes from research storage and
 * is read by the page itself.
 */

export interface SetupStudioState {
  name: string;
  seenAt: string | null;
  /** The companion's last call of any kind (at most once a minute). */
  usedAt: string | null;
  version: string | null;
  platform: string | null;
  commit: string | null;
  /** The report of the last hello that carried one; null before the companion sends one. */
  report: SetupReport | null;
  reportAt: string | null;
}

export interface SetupOutlookRuns {
  /** The newest frozen snapshot of each kind: its session and when it was frozen and arrived. */
  snapshots: { snapshot: string; day: string; frozenAt: string; receivedAt: string }[];
  outcome: { day: string; receivedAt: string } | null;
  /** The record's span: first and last session, and its rows. */
  record: { firstDay: string | null; lastDay: string | null; rows: number };
}

export interface SetupState {
  studio: SetupStudioState | null;
  store: {
    receivedAt: string;
    storeVersion: string;
    dataThrough: string | null;
    payload: CoveragePush | null;
  } | null;
  outlook: SetupOutlookRuns;
  heartbeats: { service: string; beatAt: string }[];
  /** Open alerts by rule key, with when each opened. */
  alerts: Record<string, string>;
}

const iso = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString() : null);

export async function setupState(
  tx: Transaction,
  alertKeys: readonly string[],
): Promise<SetupState> {
  // The ML host is the Studio; without one chosen, the companion seen last.
  const [host] = await tx
    .select({ connectionId: labHost.connectionId })
    .from(labHost)
    .where(eq(labHost.id, 1));
  const companions = await tx
    .select({ c: agentConnections, r: researchCompanions })
    .from(researchCompanions)
    .innerJoin(agentConnections, eq(agentConnections.id, researchCompanions.connectionId))
    .where(isNull(agentConnections.revokedAt))
    .orderBy(desc(researchCompanions.seenAt));
  const chosen =
    companions.find((x) => host?.connectionId && x.c.id === host.connectionId) ?? companions[0];
  const report = chosen?.r.setup ? SetupReport.safeParse(chosen.r.setup) : null;
  const studio: SetupStudioState | null = chosen
    ? {
        name: chosen.c.name,
        seenAt: iso(chosen.r.seenAt),
        usedAt: iso(chosen.c.lastUsedAt),
        version: chosen.r.version,
        platform: chosen.r.platform,
        commit: chosen.r.commit,
        report: report?.success ? report.data : null,
        reportAt: report?.success ? iso(chosen.r.setupAt) : null,
      }
    : null;

  const [cov] = await tx
    .select()
    .from(marketStoreCoverage)
    .orderBy(desc(marketStoreCoverage.receivedAt), desc(marketStoreCoverage.appliedAt))
    .limit(1);
  const payload = cov ? MarketStoreCoveragePush.safeParse(cov.payload) : null;

  const snapshots = await tx.execute<{
    snapshot: string;
    day: string;
    frozen_at: Date | string;
    received_at: Date | string;
  }>(sql`
    select distinct on (snapshot) snapshot, to_char(day, 'YYYY-MM-DD') as day, frozen_at, received_at
      from index_outlook_snapshot order by snapshot, frozen_at desc`);
  const [outcome] = await tx.execute<{ day: string; received_at: Date | string }>(sql`
    select to_char(day, 'YYYY-MM-DD') as day, received_at from index_outlook_outcome
     order by day desc, received_at desc limit 1`);
  const [record] = await tx.execute<{ first: string | null; last: string | null; n: number }>(sql`
    select to_char(min(day), 'YYYY-MM-DD') as first, to_char(max(day), 'YYYY-MM-DD') as last,
           count(*)::int as n from index_outlook_snapshot`);

  const beats = await tx
    .select({ service: serviceHeartbeats.service, beatAt: serviceHeartbeats.beatAt })
    .from(serviceHeartbeats);

  const open = alertKeys.length
    ? await tx
        .select({ key: alertRules.key, openedAt: executionIncidents.openedAt })
        .from(executionIncidents)
        .innerJoin(alertRules, eq(alertRules.id, executionIncidents.ruleId))
        .where(and(inArray(alertRules.key, [...alertKeys]), isNull(executionIncidents.resolvedAt)))
    : [];
  const alerts: Record<string, string> = {};
  for (const a of open) {
    const at = a.openedAt.toISOString();
    if (!alerts[a.key] || at < (alerts[a.key] as string)) alerts[a.key] = at;
  }

  return {
    studio,
    store: cov
      ? {
          receivedAt: cov.receivedAt.toISOString(),
          storeVersion: cov.storeVersion,
          dataThrough: cov.dataThrough,
          payload: payload?.success ? payload.data : null,
        }
      : null,
    outlook: {
      snapshots: snapshots.map((s) => ({
        snapshot: s.snapshot,
        day: s.day,
        frozenAt: iso(s.frozen_at) as string,
        receivedAt: iso(s.received_at) as string,
      })),
      outcome: outcome
        ? { day: outcome.day, receivedAt: iso(outcome.received_at) as string }
        : null,
      record: {
        firstDay: record?.first ?? null,
        lastDay: record?.last ?? null,
        rows: record?.n ?? 0,
      },
    },
    heartbeats: beats.map((b) => ({ service: b.service, beatAt: b.beatAt.toISOString() })),
    alerts,
  };
}
