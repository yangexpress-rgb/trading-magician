import {
  conditionSetText,
  readingsText,
  type AlertRuleDefinition,
  type ConditionSet,
  type RuleReadings,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import type { Transaction } from './client';
import { INCIDENT_TITLES, type IncidentEventKind, type IncidentKind } from './incidents';
import {
  alertRules,
  executionIncidents,
  incidentEvents,
  strategies,
  strategyRuntimes,
  tradingAccounts,
} from './schema';
import { strategyLabelSql } from './strategy-label';

/**
 * The incident log (brief v0.2 §7; N610, ADR 0161): every incident the person
 * has, open ones first, then history, newest first, with its rule, scope,
 * band, status and readings; and one incident's detail with its rule's
 * conditions as sentences and its full event history (§5). Incidents stored
 * before the event history existed (N607) get their opened and closed steps
 * from the incident row itself, so the log never starts empty.
 */

export type IncidentLogStatus =
  'open' | 'escalated' | 'resolved' | 'dismissed' | 'auto_closed' | 'closed_by_upgrade';

export interface IncidentLogRow {
  id: string;
  kind: IncidentKind;
  /** The rule's name, or the kind's title for a built-in incident. */
  title: string;
  ruleId: string | null;
  ruleName: string | null;
  band: 'notification' | 'hard' | null;
  scope: 'account' | 'run' | 'system';
  /** What it watches: the account's nickname, the run's strategy, or "Every strategy". */
  scopeName: string;
  accountId: string | null;
  accountName: string | null;
  accountMode: 'paper' | 'live' | null;
  runtimeId: string | null;
  strategyId: string | null;
  /** The run's strategy category, for the Type filter. */
  category: string | null;
  openedAt: string;
  status: IncidentLogStatus;
  resolvedAt: string | null;
  resolvedBy: 'user' | 'system' | null;
  resolution: string | null;
  /** A rule's readings in words: current while open, at the close after. */
  readings: string | null;
  summary: string;
  holdsEntries: boolean;
  pausedRuntimes: number;
}

export interface IncidentLogEvent {
  id: string;
  kind: IncidentEventKind;
  actor: 'user' | 'system';
  at: string;
  readings: string | null;
  note: string | null;
  /** Taken from the incident row, for an incident older than the history (N607). */
  derived: boolean;
}

export interface IncidentLogDetail extends IncidentLogRow {
  /** The rule as sentences, when a rule opened it. */
  rule: {
    name: string;
    description: string;
    notify: string | null;
    hard: string | null;
    consequence: string;
    autoClose: boolean;
  } | null;
  events: IncidentLogEvent[];
}

/** How many incidents the log loads; header filters and sort work on these. */
export const INCIDENT_LOG_LIMIT = 2000;

const CLOSING: readonly IncidentEventKind[] = [
  'resolved',
  'dismissed',
  'auto_closed',
  'closed_by_upgrade',
];

type Loaded = {
  incident: typeof executionIncidents.$inferSelect;
  ruleName: string | null;
  ruleDescription: string | null;
  notifySet: unknown;
  hardSet: unknown;
  consequence: string | null;
  autoClose: boolean | null;
  accountName: string | null;
  accountMode: 'paper' | 'live' | null;
  runAccountId: string | null;
  strategyId: string | null;
  strategyName: string | null;
  category: string | null;
  escalated: boolean;
  closedAs: string | null;
};

const money0 = (v: string) =>
  `$${new Decimal(v).toDecimalPlaces(0).toNumber().toLocaleString('en-US')}`;

/**
 * Readings an event stored before rules existed (the retired 125% rule kept
 * books ratio, books and equity): in words, so the history shows them too.
 */
function legacyReadingsText(readings: unknown): string | null {
  const r = readings as { ratio?: unknown; books?: unknown; equity?: unknown } | null;
  if (!r || typeof r.ratio !== 'string' || !Number.isFinite(Number(r.ratio))) return null;
  const pct = `${new Decimal(r.ratio).times(100).toDecimalPlaces(0).toString()}% books`;
  return typeof r.books === 'string' && typeof r.equity === 'string'
    ? `${pct} (${money0(r.books)} of ${money0(r.equity)} equity)`
    : pct;
}

const ruleDefinition = (r: Loaded): AlertRuleDefinition | null =>
  r.incident.ruleId && r.consequence
    ? {
        notify: (r.notifySet as ConditionSet | null) ?? null,
        hard: (r.hardSet as ConditionSet | null) ?? null,
        consequence: r.consequence as AlertRuleDefinition['consequence'],
        autoClose: r.autoClose ?? false,
      }
    : null;

function statusOf(r: Loaded): IncidentLogStatus {
  const i = r.incident;
  if (!i.resolvedAt) return r.escalated ? 'escalated' : 'open';
  if (r.closedAs === 'closed_by_upgrade') return 'closed_by_upgrade';
  if (r.closedAs === 'dismissed') return 'dismissed';
  if (r.closedAs === 'auto_closed') return 'auto_closed';
  // The system "resolving" an incident (a price incident ending) is closing it on its own.
  if (r.closedAs === 'resolved') return i.resolvedBy === 'system' ? 'auto_closed' : 'resolved';
  // Older rows: the system closed it on its own, or a person resolved it.
  return i.resolvedBy === 'system' ? 'auto_closed' : 'resolved';
}

function toRow(r: Loaded): IncidentLogRow {
  const i = r.incident;
  const def = ruleDefinition(r);
  const scope: IncidentLogRow['scope'] = i.runtimeId ? 'run' : i.accountId ? 'account' : 'system';
  const detailReadings = (i.details as { readings?: RuleReadings } | null)?.readings;
  return {
    id: i.id,
    kind: i.kind as IncidentKind,
    title: r.ruleName ?? INCIDENT_TITLES[i.kind as IncidentKind] ?? i.kind,
    ruleId: i.ruleId,
    ruleName: r.ruleName,
    band: (i.band as IncidentLogRow['band']) ?? null,
    scope,
    scopeName:
      scope === 'run'
        ? (r.strategyName ?? 'A strategy run')
        : scope === 'account'
          ? (r.accountName ?? 'An account')
          : 'Every strategy',
    accountId: i.accountId ?? r.runAccountId,
    accountName: r.accountName,
    accountMode: r.accountMode,
    runtimeId: i.runtimeId,
    strategyId: r.strategyId,
    category: r.category,
    openedAt: i.openedAt.toISOString(),
    status: statusOf(r),
    resolvedAt: i.resolvedAt ? i.resolvedAt.toISOString() : null,
    resolvedBy: (i.resolvedBy as IncidentLogRow['resolvedBy']) ?? null,
    resolution: i.resolution,
    readings:
      def && detailReadings ? readingsText(def, detailReadings) : legacyReadingsText(i.details),
    summary: i.summary,
    holdsEntries: i.holdsEntries,
    pausedRuntimes: i.pausedRuntimes,
  };
}

async function load(tx: Transaction, where: SQL | undefined, limit: number) {
  const rows = await tx
    .select({
      incident: executionIncidents,
      ruleName: alertRules.name,
      ruleDescription: alertRules.description,
      notifySet: alertRules.notifySet,
      hardSet: alertRules.hardSet,
      consequence: alertRules.consequence,
      autoClose: alertRules.autoClose,
      accountName: tradingAccounts.nickname,
      accountMode: tradingAccounts.mode,
      runAccountId: strategyRuntimes.accountId,
      strategyId: strategyRuntimes.strategyId,
      strategyName: strategyLabelSql,
      category: strategies.category,
      escalated: sql<boolean>`exists (select 1 from ${incidentEvents} e where e.incident_id = ${executionIncidents.id} and e.kind in ('escalated', 'reopened'))`,
      closedAs: sql<
        string | null
      >`(select e.kind from ${incidentEvents} e where e.incident_id = ${executionIncidents.id} and e.kind in ('resolved', 'dismissed', 'auto_closed', 'closed_by_upgrade') order by e.at desc limit 1)`,
    })
    .from(executionIncidents)
    .leftJoin(alertRules, eq(alertRules.id, executionIncidents.ruleId))
    .leftJoin(strategyRuntimes, eq(strategyRuntimes.id, executionIncidents.runtimeId))
    // A run's incident is on the run's account, so the Account column and filter find it.
    .leftJoin(
      tradingAccounts,
      eq(
        tradingAccounts.id,
        sql`coalesce(${executionIncidents.accountId}, ${strategyRuntimes.accountId})`,
      ),
    )
    .leftJoin(strategies, eq(strategies.id, strategyRuntimes.strategyId))
    .where(where)
    // Open incidents first, then history; newest first in each (§7).
    .orderBy(sql`${executionIncidents.resolvedAt} is null desc`, desc(executionIncidents.openedAt))
    .limit(limit);
  return rows as Loaded[];
}

/** The person's incidents for the log (row-level security keeps them theirs). */
export async function listIncidentLog(
  tx: Transaction,
  limit = INCIDENT_LOG_LIMIT,
): Promise<{ rows: IncidentLogRow[]; total: number }> {
  const rows = await load(tx, undefined, limit);
  const [count] = await tx.select({ n: sql<number>`count(*)::int` }).from(executionIncidents);
  return { rows: rows.map(toRow), total: count?.n ?? rows.length };
}

const CONSEQUENCE_TEXT: Record<string, string> = {
  hold_entries:
    'A hard error holds new starts and new entries on the account until a person resolves it; exits, stops and covered calls keep running.',
  pause_runs: 'A hard error pauses the account’s runs until a person resolves it.',
};

/** One incident with its rule in sentences and its whole history (§7 detail view). */
export async function incidentLogDetail(
  tx: Transaction,
  incidentId: string,
): Promise<IncidentLogDetail | undefined> {
  const [loaded] = await load(tx, eq(executionIncidents.id, incidentId), 1);
  if (!loaded) return undefined;
  const row = toRow(loaded);
  const def = ruleDefinition(loaded);
  const stored = await tx
    .select()
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incidentId)))
    .orderBy(asc(incidentEvents.at), asc(incidentEvents.id));
  const events: IncidentLogEvent[] = stored.map((e) => ({
    id: e.id,
    kind: e.kind as IncidentEventKind,
    actor: e.actor as IncidentLogEvent['actor'],
    at: e.at.toISOString(),
    readings: e.readings
      ? def
        ? readingsText(def, e.readings as RuleReadings)
        : legacyReadingsText(e.readings)
      : null,
    note: e.note,
    derived: false,
  }));
  const i = loaded.incident;
  // An incident from before the history keeps its opened and closed steps (N607).
  if (!events.some((e) => e.kind === 'opened'))
    events.unshift({
      id: `${i.id}:opened`,
      kind: 'opened',
      actor: 'system',
      at: i.openedAt.toISOString(),
      readings: null,
      note: i.summary,
      derived: true,
    });
  if (i.resolvedAt && !events.some((e) => CLOSING.includes(e.kind)))
    events.push({
      id: `${i.id}:closed`,
      kind: i.resolvedBy === 'system' ? 'auto_closed' : 'resolved',
      actor: (i.resolvedBy as IncidentLogEvent['actor']) ?? 'user',
      at: i.resolvedAt.toISOString(),
      readings: null,
      note: i.resolution,
      derived: true,
    });
  return {
    ...row,
    rule:
      def && loaded.ruleName
        ? {
            name: loaded.ruleName,
            description: loaded.ruleDescription ?? '',
            notify: conditionSetText(def.notify),
            hard: conditionSetText(def.hard),
            consequence: CONSEQUENCE_TEXT[def.consequence] ?? def.consequence,
            autoClose: def.autoClose,
          }
        : null,
    events,
  };
}
