import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { recordAudit } from './audit';
import type { Transaction } from './client';
import { notify, type NotificationKind } from './notifications';
import { OrderError } from './orders';
import type { INCIDENT_KINDS } from './schema';
import {
  brokerOrders,
  executionIncidents,
  incidentEvents,
  strategies,
  strategyRuntimes,
} from './schema';
import { strategyLabelSql } from './strategy-label';

/**
 * Execution incidents (Design v1.0 §8.5–8.6; ADR 0014): a reconciliation
 * mismatch, repeated rejections, stale or missing prices, or a lost broker
 * connection. Opening one can pause the runtimes it affects, because safety
 * is uncertain; each is shown until a person (or, for passing data problems,
 * the system) resolves it. Only one incident per kind and subject is open at a
 * time, so a problem that persists is not reported over and over.
 */

export type IncidentKind = (typeof INCIDENT_KINDS)[number];

const NOTIFICATION_FOR: Record<IncidentKind, NotificationKind> = {
  reconciliation_mismatch: 'reconciliation_mismatch',
  repeated_rejects: 'risk_pause',
  stale_data: 'stale_data',
  feed_loss: 'disconnect',
  broker_disconnected: 'disconnect',
  safety_close: 'triggered',
  account_daily_loss: 'risk_pause',
  account_drawdown: 'risk_pause',
  account_feed: 'disconnect',
  // Account monitoring (N469): warnings, never pauses.
  account_shortfall: 'account_alert',
  account_buying_power: 'account_alert',
  account_oversubscribed: 'account_alert',
  account_drift: 'reconciliation_mismatch',
  // Rules (N605): every rule incident is an account alert today (account scope).
  rule_alert: 'account_alert',
  strategy_loss_stop: 'risk_pause',
  feed_failover: 'disconnect',
  // N667: told like an app cancel, which is what each try ended in.
  close_blocked: 'order_canceled',
  // N685: told like the order's own refusal, which it stands in for.
  entry_not_taken: 'order_rejected',
  // N733: told like an order that ended unfilled, which is what it was.
  open_batch_miss: 'order_canceled',
};

export const INCIDENT_TITLES: Record<IncidentKind, string> = {
  reconciliation_mismatch: 'Orders or positions do not match the broker',
  repeated_rejects: 'Paused after repeated rejected orders',
  stale_data: 'Prices are stale',
  feed_loss: 'Live prices are missing',
  broker_disconnected: 'The paper broker is not responding',
  safety_close: 'Safety close: positions were sold',
  account_daily_loss: 'Account daily loss limit reached',
  account_drawdown: 'Account maximum drawdown reached',
  account_feed: 'An account’s data feed stopped',
  account_shortfall: 'Orders not yet sent are more than the account can fill',
  account_buying_power: 'The broker refused an order for buying power',
  account_oversubscribed: 'Strategies’ books are more than the account holds',
  account_drift: 'The account differs from the broker at the close',
  rule_alert: 'A rule raised an alert',
  strategy_loss_stop: 'A strategy reached its own loss limit',
  feed_failover: 'Prices moved to a backup feed',
  close_blocked: 'A close stopped for the session after repeated unfilled tries',
  entry_not_taken: 'An Entry the strategy decided was not taken',
  open_batch_miss: 'An order at the open was not filled in full',
};

export interface OpenIncidentInput {
  userId: string;
  kind: IncidentKind;
  runtimeId?: string | undefined;
  accountId?: string | undefined;
  summary: string;
  details?: Record<string, unknown>;
  /** Running runtimes to pause because of it (§8.6). */
  pause?: string[] | undefined;
  /** Where the notification should lead. */
  link?: string | undefined;
  /**
   * Feed incidents come from every runtime at once, so one outage is told once
   * (N328): `first_of_kind` notifies only when no other incident of the kind is
   * open for the person, and leaves the per-strategy pause notice to the
   * Orders page. Default `always`.
   */
  notify?: 'always' | 'first_of_kind' | 'never' | undefined;
  /** The rule that opened it, its band and whether it holds entries (N605, N606). */
  ruleId?: string | undefined;
  band?: 'notification' | 'hard' | undefined;
  holdsEntries?: boolean | undefined;
  /** The notification's title, in place of the kind's (a rule's own name). */
  title?: string | undefined;
  /** Readings recorded on the "opened" event (N607). */
  readings?: Record<string, unknown> | undefined;
  /** A rule incident's subject (N613). */
  subjectId?: string | undefined;
  /** The notification's kind, in place of the incident kind's (a rule keeps its old notice's kind). */
  notificationKind?: NotificationKind | undefined;
}

export type IncidentEventKind =
  | 'opened'
  | 'escalated'
  | 'dismissed'
  | 'resolve_refused'
  | 'resolved'
  | 'reopened'
  | 'auto_closed'
  | 'closed_by_upgrade'
  | 'paused'
  | 'auto_resumed'
  | 'retry_scheduled'
  | 'gave_up'
  | 'entries_held'
  | 'note';

/**
 * One step in an incident's history (brief v0.2 §5; N607, ADR 0159), with the
 * readings at that moment. Never changed or deleted. A dedupe key folds
 * repeats into one line.
 */
export async function recordIncidentEvent(
  tx: Transaction,
  input: {
    userId: string;
    incidentId: string;
    kind: IncidentEventKind;
    actor: 'system' | 'user';
    readings?: Record<string, unknown> | undefined;
    note?: string | undefined;
    dedupeKey?: string | undefined;
    at?: Date | undefined;
  },
): Promise<void> {
  await tx
    .insert(incidentEvents)
    .values({
      userId: input.userId,
      incidentId: input.incidentId,
      kind: input.kind,
      actor: input.actor,
      readings: input.readings ?? null,
      note: input.note ? input.note.slice(0, 500) : null,
      dedupeKey: input.dedupeKey ?? null,
      ...(input.at ? { at: input.at } : {}),
    })
    .onConflictDoNothing();
}

/** The runtime's or account's open incident of a kind, if one (N607). */
export async function openIncidentOf(
  tx: Transaction,
  kind: IncidentKind,
  subject: { runtimeId?: string; accountId?: string },
  /** The latest one even if resolved (a resume after a clean reconcile). */
  includeResolved = false,
): Promise<string | undefined> {
  const [row] = await tx
    .select({ id: executionIncidents.id })
    .from(executionIncidents)
    .where(
      and(
        eq(executionIncidents.kind, kind),
        includeResolved ? undefined : isNull(executionIncidents.resolvedAt),
        subject.runtimeId ? eq(executionIncidents.runtimeId, subject.runtimeId) : undefined,
        subject.accountId ? eq(executionIncidents.accountId, subject.accountId) : undefined,
      ),
    )
    .orderBy(desc(executionIncidents.openedAt))
    .limit(1);
  return row?.id;
}

/** Opens an incident unless the same one is already open. */
export async function openIncident(
  tx: Transaction,
  input: OpenIncidentInput,
): Promise<{ incidentId: string; created: boolean }> {
  const [row] = await tx
    .insert(executionIncidents)
    .values({
      userId: input.userId,
      kind: input.kind,
      runtimeId: input.runtimeId ?? null,
      accountId: input.accountId ?? null,
      summary: input.summary.slice(0, 500),
      details: input.details ?? {},
      ruleId: input.ruleId ?? null,
      band: input.band ?? null,
      holdsEntries: input.holdsEntries ?? false,
      subjectId: input.subjectId ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: executionIncidents.id });
  if (!row) {
    const [existing] = await tx
      .select({ id: executionIncidents.id })
      .from(executionIncidents)
      .where(
        and(
          eq(executionIncidents.kind, input.kind),
          isNull(executionIncidents.resolvedAt),
          input.runtimeId
            ? eq(executionIncidents.runtimeId, input.runtimeId)
            : isNull(executionIncidents.runtimeId),
          input.accountId
            ? eq(executionIncidents.accountId, input.accountId)
            : isNull(executionIncidents.accountId),
          input.ruleId
            ? eq(executionIncidents.ruleId, input.ruleId)
            : isNull(executionIncidents.ruleId),
          input.subjectId
            ? eq(executionIncidents.subjectId, input.subjectId)
            : isNull(executionIncidents.subjectId),
        ),
      );
    if (!existing) return { incidentId: '', created: false };
    // Still unsafe: anything that started trading the same subject since is paused too.
    const more = await pauseForIncident(tx, input, existing.id);
    if (more.length > 0) {
      await tx
        .update(executionIncidents)
        .set({ pausedRuntimes: sql`${executionIncidents.pausedRuntimes} + ${more.length}` })
        .where(eq(executionIncidents.id, existing.id));
      await recordIncidentEvent(tx, {
        userId: input.userId,
        incidentId: existing.id,
        kind: 'paused',
        actor: 'system',
        note: `Also paused: ${more.map((p) => p.name).join(', ')}`,
      });
    }
    return { incidentId: existing.id, created: false };
  }

  const paused = await pauseForIncident(tx, input, row.id);
  await recordIncidentEvent(tx, {
    userId: input.userId,
    incidentId: row.id,
    kind: 'opened',
    actor: 'system',
    readings: input.readings,
    note:
      paused.length > 0
        ? `${input.summary.slice(0, 380)} Paused: ${paused.map((p) => p.name).join(', ')}`
        : input.summary,
  });
  const tell =
    input.notify === 'never'
      ? false
      : input.notify !== 'first_of_kind' ||
        !(await otherOpenOfKind(tx, input.userId, input.kind, row.id));
  if (paused.length > 0) {
    await tx
      .update(executionIncidents)
      .set({ pausedRuntimes: paused.length })
      .where(eq(executionIncidents.id, row.id));
  }
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'system',
    action: 'incident.opened',
    resourceType: 'execution_incident',
    resourceId: row.id,
    context: {
      kind: input.kind,
      runtimeId: input.runtimeId ?? null,
      accountId: input.accountId ?? null,
      pausedRuntimes: paused.map((p) => p.id),
    },
  });
  if (!tell) return { incidentId: row.id, created: true };
  await notify(tx, {
    userId: input.userId,
    kind: input.notificationKind ?? NOTIFICATION_FOR[input.kind],
    title: input.title ?? INCIDENT_TITLES[input.kind],
    body:
      paused.length > 0
        ? `${input.summary} Paused: ${paused.map((p) => p.name).join(', ')}.`
        : input.summary,
    link: input.link ?? '/orders',
    resourceType: 'execution_incident',
    resourceId: row.id,
    dedupeKey: `incident:${row.id}`,
  });
  return { incidentId: row.id, created: true };
}

async function pauseForIncident(tx: Transaction, input: OpenIncidentInput, incidentId: string) {
  if (!input.pause || input.pause.length === 0) return [];
  const rows = await tx
    .update(strategyRuntimes)
    .set({ status: 'paused', pauseReason: input.summary.slice(0, 500) })
    .where(and(inArray(strategyRuntimes.id, input.pause), eq(strategyRuntimes.status, 'running')))
    .returning({ id: strategyRuntimes.id, strategyId: strategyRuntimes.strategyId });
  if (rows.length === 0) return [];
  const names = new Map(
    (
      await tx
        .select({ id: strategies.id, name: strategyLabelSql })
        .from(strategies)
        .where(
          inArray(
            strategies.id,
            rows.map((r) => r.strategyId),
          ),
        )
    ).map((s) => [s.id, s.name ?? 'A strategy']),
  );
  const paused = rows.map((r) => ({ ...r, name: names.get(r.strategyId) ?? 'A strategy' }));
  for (const p of paused) {
    await recordAudit(tx, {
      userId: input.userId,
      actorType: 'system',
      action: 'runtime.auto_paused',
      resourceType: 'strategy_runtime',
      resourceId: p.id,
      context: { incidentId, kind: input.kind, reason: input.summary.slice(0, 500) },
    });
    // A feed outage's one notice already names what it paused (N328).
    if (NOTIFICATION_FOR[input.kind] !== 'risk_pause' && (input.notify ?? 'always') === 'always') {
      await notify(tx, {
        userId: input.userId,
        kind: 'risk_pause',
        title: `${p.name} paused`,
        body: input.summary,
        link: `/orders?strategy=${p.strategyId}`,
        resourceType: 'strategy_runtime',
        resourceId: p.id,
        dedupeKey: `pause:${incidentId}:${p.id}`,
      });
    }
  }
  return paused;
}

/** Whether the person has another open incident of this kind (N328). */
async function otherOpenOfKind(
  tx: Transaction,
  userId: string,
  kind: IncidentKind,
  exceptId: string,
  onlyBad = false,
): Promise<boolean> {
  const [row] = await tx
    .select({ n: sql<number>`1` })
    .from(executionIncidents)
    .where(
      and(
        eq(executionIncidents.userId, userId),
        eq(executionIncidents.kind, kind),
        isNull(executionIncidents.resolvedAt),
        sql`${executionIncidents.id} <> ${exceptId}`,
        onlyBad ? sql`(${executionIncidents.details} ->> 'bad') = 'true'` : sql`true`,
      ),
    )
    .limit(1);
  return Boolean(row);
}

/** Whether the person has an open incident of this kind (N328). */
export async function hasOpenIncidentOfKind(
  tx: Transaction,
  userId: string,
  kind: IncidentKind,
): Promise<boolean> {
  return otherOpenOfKind(tx, userId, kind, '00000000-0000-0000-0000-000000000000');
}

/**
 * Opens or updates a runtime's price incident (N328). Its wording follows the
 * prices as they are now, and it notifies once per outage: when the first
 * runtime's prices go bad while no other runtime's are, not on every pass and
 * not for each runtime. A symbol that is only subscribed but silent (N276
 * quiet, orders still go) is listed without a notification.
 */
export async function openPriceIncident(
  tx: Transaction,
  input: {
    userId: string;
    runtimeId: string;
    summary: string;
    /** Whether prices are missing or stale (orders refused), not only silent. */
    bad: boolean;
    symbols: string[];
    link: string;
    /** The rule "Prices stale" it belongs to (N614). */
    ruleId?: string | undefined;
  },
): Promise<{ incidentId: string; created: boolean; notified: boolean }> {
  const [existing] = await tx
    .select({ id: executionIncidents.id, details: executionIncidents.details })
    .from(executionIncidents)
    .where(
      and(
        eq(executionIncidents.userId, input.userId),
        eq(executionIncidents.kind, 'stale_data'),
        eq(executionIncidents.runtimeId, input.runtimeId),
        isNull(executionIncidents.resolvedAt),
      ),
    )
    .limit(1);
  const wasBad = (existing?.details as { bad?: boolean } | undefined)?.bad === true;
  const details = {
    state: input.bad ? 'stale' : 'silent',
    bad: wasBad || input.bad,
    symbols: input.symbols.slice(0, 50),
  };
  let incidentId: string;
  let created = false;
  if (existing) {
    incidentId = existing.id;
    await tx
      .update(executionIncidents)
      .set({
        summary: input.summary.slice(0, 500),
        details: sql`${executionIncidents.details} || ${JSON.stringify(details)}::jsonb`,
      })
      .where(eq(executionIncidents.id, existing.id));
  } else {
    const opened = await openIncident(tx, {
      userId: input.userId,
      kind: 'stale_data',
      runtimeId: input.runtimeId,
      summary: input.summary,
      details,
      link: input.link,
      ruleId: input.ruleId,
      band: input.ruleId ? 'notification' : undefined,
      // Told below, once per outage.
      notify: 'never',
    });
    if (!opened.incidentId) return { incidentId: '', created: false, notified: false };
    incidentId = opened.incidentId;
    created = opened.created;
  }
  // The outage starts with the first runtime whose prices go bad.
  let notified = false;
  if (
    input.bad &&
    !wasBad &&
    !(await otherOpenOfKind(tx, input.userId, 'stale_data', incidentId, true))
  ) {
    await notify(tx, {
      userId: input.userId,
      kind: 'stale_data',
      title: INCIDENT_TITLES.stale_data,
      body: input.summary,
      link: input.link,
      resourceType: 'execution_incident',
      resourceId: incidentId,
      dedupeKey: `incident:${incidentId}`,
    });
    notified = true;
  }
  return { incidentId, created, notified };
}

/** "3 min 12 s", "45 s", "1 h 4 min". */
export function durationText(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 === 0 ? `${m} min` : `${m} min ${s % 60} s`;
  const h = Math.floor(m / 60);
  return m % 60 === 0 ? `${h} h` : `${h} h ${m % 60} min`;
}

/**
 * Closes a runtime's price incident once its prices have been current again
 * (N328), recording how long it lasted. When it was the last runtime with bad
 * prices, one notification says the outage is over and how long it took.
 */
export async function closePriceIncident(
  tx: Transaction,
  input: { userId: string; runtimeId: string; durationSec: number; why: string; link: string },
): Promise<boolean> {
  const open = await tx
    .select({
      id: executionIncidents.id,
      details: executionIncidents.details,
      summary: executionIncidents.summary,
    })
    .from(executionIncidents)
    .where(
      and(
        eq(executionIncidents.userId, input.userId),
        eq(executionIncidents.kind, 'stale_data'),
        eq(executionIncidents.runtimeId, input.runtimeId),
        isNull(executionIncidents.resolvedAt),
      ),
    );
  if (open.length === 0) return false;
  const took = durationText(input.durationSec);
  for (const i of open) {
    await resolveIncident(tx, {
      userId: input.userId,
      incidentId: i.id,
      by: 'system',
      note: `Closed on its own after ${took}: ${input.why}.`,
    });
    await tx
      .update(executionIncidents)
      .set({
        details: sql`${executionIncidents.details} || ${JSON.stringify({ durationSec: Math.round(input.durationSec) })}::jsonb`,
      })
      .where(eq(executionIncidents.id, i.id));
  }
  const wasBad = open.some((i) => (i.details as { bad?: boolean }).bad === true);
  const [first] = open;
  if (!wasBad || !first) return true;
  if (await otherOpenOfKind(tx, input.userId, 'stale_data', first.id, true)) return true;
  const symbols = ((first.details as { symbols?: string[] }).symbols ?? []).join(', ');
  await notify(tx, {
    userId: input.userId,
    kind: 'stale_data',
    title: 'Prices are current again',
    body: `Live prices${symbols ? ` for ${symbols}` : ''} are current again after ${took}. The incident closed on its own.`,
    link: input.link,
    resourceType: 'execution_incident',
    resourceId: first.id,
    dedupeKey: `incident_closed:${first.id}`,
  });
  return true;
}

/** Closes an open incident. A person's resolution can carry a note. */
export async function resolveIncident(
  tx: Transaction,
  input: {
    userId: string;
    incidentId: string;
    by: 'user' | 'system';
    note?: string | undefined;
    /** How the history names it (N607): resolved by default. */
    event?: 'resolved' | 'dismissed' | 'auto_closed' | undefined;
    readings?: Record<string, unknown> | undefined;
  },
): Promise<void> {
  const rows = await tx
    .update(executionIncidents)
    .set({
      resolvedAt: new Date(),
      resolvedBy: input.by,
      resolution: input.note ? input.note.slice(0, 500) : null,
    })
    .where(and(eq(executionIncidents.id, input.incidentId), isNull(executionIncidents.resolvedAt)))
    .returning({ id: executionIncidents.id, kind: executionIncidents.kind });
  const [row] = rows;
  if (!row) {
    if (input.by === 'system') return;
    throw new OrderError('not_found', 'This incident is not open');
  }
  await recordIncidentEvent(tx, {
    userId: input.userId,
    incidentId: row.id,
    kind: input.event ?? 'resolved',
    actor: input.by,
    readings: input.readings,
    note: input.note,
  });
  await recordAudit(tx, {
    userId: input.userId,
    actorType: input.by,
    action: 'incident.resolved',
    resourceType: 'execution_incident',
    resourceId: row.id,
    context: { kind: row.kind, ...(input.note ? { note: input.note.slice(0, 500) } : {}) },
  });
}

/** Resolves the open incident of a kind for a runtime, once the condition has passed. */
export async function resolveIncidentsOf(
  tx: Transaction,
  userId: string,
  kind: IncidentKind,
  runtimeId: string,
  note: string,
): Promise<void> {
  const open = await tx
    .select({ id: executionIncidents.id })
    .from(executionIncidents)
    .where(
      and(
        eq(executionIncidents.kind, kind),
        eq(executionIncidents.runtimeId, runtimeId),
        isNull(executionIncidents.resolvedAt),
      ),
    );
  for (const i of open) {
    await resolveIncident(tx, { userId, incidentId: i.id, by: 'system', note });
  }
}

export interface IncidentRow {
  id: string;
  kind: IncidentKind;
  runtimeId: string | null;
  accountId: string | null;
  summary: string;
  details: unknown;
  pausedRuntimes: number;
  openedAt: string;
  /** A rule incident's band, and whether it holds entries (N605, N606). */
  band: 'notification' | 'hard' | null;
  holdsEntries: boolean;
  ruleId: string | null;
}

export interface ClosedIncidentRow extends IncidentRow {
  resolvedAt: string;
  resolution: string | null;
  /** How long it lasted, when the system closed it (N328). */
  durationSec: number | null;
}

/**
 * Price incidents that closed themselves in the last few hours (N328), so the
 * Orders page can show that an outage happened and how long it lasted.
 */
export async function listRecentlyClosedFeedIncidents(
  tx: Transaction,
  withinMs = 4 * 60 * 60_000,
): Promise<ClosedIncidentRow[]> {
  const rows = await tx
    .select()
    .from(executionIncidents)
    .where(
      and(
        inArray(executionIncidents.kind, ['stale_data', 'feed_loss']),
        eq(executionIncidents.resolvedBy, 'system'),
        sql`${executionIncidents.resolvedAt} > now() - make_interval(secs => ${withinMs / 1000})`,
      ),
    )
    .orderBy(desc(executionIncidents.resolvedAt))
    .limit(10);
  return rows.map((r) => {
    const d = (r.details ?? {}) as { durationSec?: unknown };
    return {
      id: r.id,
      kind: r.kind as IncidentKind,
      runtimeId: r.runtimeId,
      accountId: r.accountId,
      summary: r.summary,
      details: r.details,
      pausedRuntimes: r.pausedRuntimes,
      openedAt: r.openedAt.toISOString(),
      band: r.band as IncidentRow['band'],
      holdsEntries: r.holdsEntries,
      ruleId: r.ruleId,
      resolvedAt: (r.resolvedAt ?? r.openedAt).toISOString(),
      resolution: r.resolution,
      durationSec: typeof d.durationSec === 'number' ? d.durationSec : null,
    };
  });
}

export async function listOpenIncidents(tx: Transaction): Promise<IncidentRow[]> {
  const rows = await tx
    .select()
    .from(executionIncidents)
    .where(isNull(executionIncidents.resolvedAt))
    .orderBy(desc(executionIncidents.openedAt))
    .limit(50);
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind as IncidentKind,
    runtimeId: r.runtimeId,
    accountId: r.accountId,
    summary: r.summary,
    details: r.details,
    pausedRuntimes: r.pausedRuntimes,
    openedAt: r.openedAt.toISOString(),
    band: r.band as IncidentRow['band'],
    holdsEntries: r.holdsEntries,
    ruleId: r.ruleId,
  }));
}

/** Whether an incident of this kind is open for the runtime. */
export async function hasOpenIncident(
  tx: Transaction,
  kind: IncidentKind,
  runtimeId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ n: sql<number>`1` })
    .from(executionIncidents)
    .where(
      and(
        eq(executionIncidents.kind, kind),
        eq(executionIncidents.runtimeId, runtimeId),
        isNull(executionIncidents.resolvedAt),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/**
 * Resolves an account's open incidents of a kind, once the condition has
 * passed: a reconciliation that comes back clean closes its mismatch (N301).
 * Returns how many were resolved.
 */
export async function resolveAccountIncidents(
  tx: Transaction,
  userId: string,
  kind: IncidentKind,
  accountId: string,
  note: string,
): Promise<number> {
  const open = await tx
    .select({ id: executionIncidents.id })
    .from(executionIncidents)
    .where(
      and(
        eq(executionIncidents.kind, kind),
        eq(executionIncidents.accountId, accountId),
        isNull(executionIncidents.resolvedAt),
      ),
    );
  for (const i of open) {
    await resolveIncident(tx, { userId, incidentId: i.id, by: 'system', note });
  }
  return open.length;
}

export interface SafetyCloseInput {
  userId: string;
  runtimeId: string;
  strategyId: string;
  /** The strategy as people see it, number first. */
  strategyName: string;
  /** Why, in words; the same text each closing order records. */
  reason: string;
  /** What was closed. */
  symbols: readonly string[];
  at: Date;
}

/**
 * Logs a safety close in the incident log, with its reason, and notifies
 * (N306, ADR 0105). It pauses nothing. A newer safety close for the same
 * strategy replaces one still open, so each stays listed with its own reason.
 */
export async function recordSafetyClose(tx: Transaction, input: SafetyCloseInput): Promise<string> {
  await resolveIncidentsOf(
    tx,
    input.userId,
    'safety_close',
    input.runtimeId,
    'A newer safety close replaced this one',
  );
  const list =
    input.symbols.length <= 8
      ? input.symbols.join(', ')
      : `${input.symbols.slice(0, 8).join(', ')} and ${input.symbols.length - 8} more`;
  const { incidentId } = await openIncident(tx, {
    userId: input.userId,
    kind: 'safety_close',
    runtimeId: input.runtimeId,
    summary: `${input.strategyName} sold ${list}. ${input.reason}`,
    details: { reason: input.reason, symbols: [...input.symbols], at: input.at.toISOString() },
    link: `/orders?strategy=${input.strategyId}`,
  });
  return incidentId;
}

/**
 * A run's own daily loss limit or maximum drawdown stopped its entries
 * (inventory 3.8; N608, ADR 0159). These stay strategy settings; the stop is
 * logged as a run incident that pauses nothing and closes itself once
 * neither is reached.
 */
export async function noteStrategyLossStop(
  tx: Transaction,
  input: {
    userId: string;
    runtimeId: string;
    strategyId: string;
    strategyName: string;
    dailyLossHit: boolean;
    drawdownHit: boolean;
  },
): Promise<void> {
  if (!input.dailyLossHit && !input.drawdownHit) {
    const open = await openIncidentOf(tx, 'strategy_loss_stop', { runtimeId: input.runtimeId });
    if (open)
      await resolveIncident(tx, {
        userId: input.userId,
        incidentId: open,
        by: 'system',
        event: 'auto_closed',
        note: 'Neither the daily loss limit nor the maximum drawdown is reached now.',
      });
    return;
  }
  const limit = input.dailyLossHit ? 'daily loss limit' : 'maximum drawdown';
  await openIncident(tx, {
    userId: input.userId,
    kind: 'strategy_loss_stop',
    runtimeId: input.runtimeId,
    summary: `${input.strategyName} reached its ${limit}: no new Entry orders while it is reached; Exit rules keep running.`,
    details: { dailyLossHit: input.dailyLossHit, drawdownHit: input.drawdownHit },
    link: `/orders?strategy=${input.strategyId}`,
    // The run's own notice already tells the person, once a day.
    notify: 'never',
  });
}

/** N667: why an order ended, as its record says. */
export async function orderEndReason(tx: Transaction, intentId: string): Promise<string | null> {
  const [row] = await tx
    .select({ reason: brokerOrders.reason })
    .from(brokerOrders)
    .where(eq(brokerOrders.intentId, intentId));
  return row?.reason ?? null;
}
