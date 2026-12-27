import {
  MarketStoreCoveragePush,
  SETUP_RUNS_KEPT,
  SetupReport,
  type MarketStoreCoveragePush as CoveragePush,
  type SetupRun,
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
  setupChanges,
  setupRuns,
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
  /** N911: each job's last runs, newest first, whichever host reported them. */
  runs: Record<string, SetupRun[]>;
  /** N911: the last restarts, installs and switches, newest first. */
  changes: SetupChange[];
}

export type SetupChangeKind = 'restart' | 'install' | 'switch';

export interface SetupChange {
  at: string;
  kind: SetupChangeKind;
  /** A switch's registry id, or the host ('studio', 'store', 'railway'). */
  what: string;
  from: string | null;
  to: string | null;
}

/** How many changes the page shows (spec v1 §3.5) and how many are kept. */
export const SETUP_CHANGES_SHOWN = 20;
const SETUP_CHANGES_KEPT = 200;

const clipped = (v: string | null | undefined, max: number) => (v ? v.slice(0, max) : null);

/**
 * Keeps runs of jobs (N911): a run already there (same job and start) takes the newer end and
 * result; each job keeps its newest SETUP_RUNS_KEPT.
 */
export async function recordSetupRuns(
  tx: Transaction,
  host: 'studio' | 'railway' | 'store',
  runs: readonly (SetupRun & { jobId: string })[],
): Promise<void> {
  if (!runs.length) return;
  const rows = runs.map((r) => ({
    jobId: r.jobId.slice(0, 60),
    startedAt: new Date(r.start),
    endedAt: r.end ? new Date(r.end) : null,
    ok: r.ok,
    result: clipped(r.result, 240),
    host,
  }));
  await tx
    .insert(setupRuns)
    .values(rows)
    .onConflictDoUpdate({
      target: [setupRuns.jobId, setupRuns.startedAt],
      set: {
        endedAt: sql`excluded.ended_at`,
        ok: sql`excluded.ok`,
        result: sql`excluded.result`,
      },
    });
  const ids = [...new Set(rows.map((r) => r.jobId))];
  await tx.execute(sql`
    delete from setup_run r using (
      select job_id, started_at,
             row_number() over (partition by job_id order by started_at desc) as n
        from setup_run where job_id in (${sql.join(
          ids.map((i) => sql`${i}`),
          sql`, `,
        )})
    ) x
    where r.job_id = x.job_id and r.started_at = x.started_at and x.n > ${SETUP_RUNS_KEPT}`);
}

/** Records one restart, install or switch (N911); the same one twice is kept once. */
export async function recordSetupChange(tx: Transaction, change: SetupChange): Promise<void> {
  await tx
    .insert(setupChanges)
    .values({
      at: new Date(change.at),
      kind: change.kind,
      what: change.what.slice(0, 60),
      fromValue: clipped(change.from, 120),
      toValue: clipped(change.to, 120),
    })
    .onConflictDoNothing();
  await tx.execute(sql`
    delete from setup_change where id not in (
      select id from setup_change order by at desc limit ${SETUP_CHANGES_KEPT})`);
}

/**
 * Notes an install on a host that reports nothing else (Railway's worker, at start): a commit other
 * than the last one noted is a new change (N911).
 */
export async function recordInstall(
  tx: Transaction,
  what: string,
  commit: string,
  at: Date,
): Promise<boolean> {
  const [last] = await tx
    .select({ to: setupChanges.toValue })
    .from(setupChanges)
    .where(and(eq(setupChanges.kind, 'install'), eq(setupChanges.what, what)))
    .orderBy(desc(setupChanges.at))
    .limit(1);
  if (last?.to === commit) return false;
  await recordSetupChange(tx, {
    at: at.toISOString(),
    kind: 'install',
    what,
    from: last?.to ?? null,
    to: commit,
  });
  return true;
}

/**
 * What changed on the Studio between two of its reports (N911): a new commit or a new start is a
 * restart, a switch set to another value is a switch.
 */
export function studioChanges(
  before: { commit: string | null; report: SetupReport | null },
  after: { commit: string | null; report: SetupReport },
  now: Date,
): SetupChange[] {
  const out: SetupChange[] = [];
  const startedAt = after.report.startedAt;
  if (
    (after.commit && before.commit && after.commit !== before.commit) ||
    (startedAt && before.report?.startedAt && startedAt !== before.report.startedAt)
  )
    out.push({
      at: startedAt ?? now.toISOString(),
      kind: 'restart',
      what: 'studio',
      from: before.commit,
      to: after.commit,
    });
  if (before.report)
    for (const sw of after.report.switches) {
      const was = before.report.switches.find((x) => x.id === sw.id);
      if (was && was.value !== sw.value)
        out.push({
          at: sw.since ?? now.toISOString(),
          kind: 'switch',
          what: sw.id,
          from: was.value,
          to: sw.value,
        });
    }
  return out;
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

  const runRows = await tx
    .select()
    .from(setupRuns)
    .orderBy(setupRuns.jobId, desc(setupRuns.startedAt));
  const runs: Record<string, SetupRun[]> = {};
  for (const r of runRows) {
    const list = (runs[r.jobId] ??= []);
    if (list.length < SETUP_RUNS_KEPT)
      list.push({
        start: r.startedAt.toISOString(),
        end: iso(r.endedAt),
        ok: r.ok,
        result: r.result,
      });
  }
  const changes = await tx
    .select()
    .from(setupChanges)
    .orderBy(desc(setupChanges.at))
    .limit(SETUP_CHANGES_SHOWN);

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
    runs,
    changes: changes.map((c) => ({
      at: c.at.toISOString(),
      kind: c.kind as SetupChangeKind,
      what: c.what,
      from: c.fromValue,
      to: c.toValue,
    })),
  };
}
