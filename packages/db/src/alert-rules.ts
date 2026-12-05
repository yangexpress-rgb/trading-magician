import {
  BOOKS_OVER_ACCOUNT,
  brokerFiguresStaleAfterMs,
  conditionSetText,
  hardStillHolds,
  readingsText,
  regularSessionOpenAt,
  ruleStep,
  type AlertRuleDefinition,
  type ConditionSet,
  type IncidentBand,
  type RuleBand,
  type RuleReadings,
  type RuleState,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { AccountMonitorCard } from './account-monitor';
import type { Transaction } from './client';
import { openIncident, recordIncidentEvent, resolveIncident } from './incidents';
import { notify } from './notifications';
import {
  alertRuleStates,
  alertRules,
  executionIncidents,
  orderIntents,
  strategyRuntimes,
} from './schema';

/**
 * Error & notification rules (brief v0.2; N605–N607, ADR 0159): the stored
 * rules, their per-subject state, and the evaluation that opens, escalates and
 * auto-closes their incidents. The pure decisions live in @tm/domain
 * (`ruleStep`); this module reads the readings, keeps the state and writes the
 * incidents and their history.
 */

export interface StoredRule {
  id: string;
  key: string;
  name: string;
  description: string;
  scope: 'account' | 'run' | 'system';
  definition: AlertRuleDefinition;
  enabled: boolean;
}

/** The seed rules, inserted once per person with the default thresholds (§2, §6). */
export async function ensureSeedRules(tx: Transaction, userId: string): Promise<void> {
  const seed = BOOKS_OVER_ACCOUNT;
  await tx
    .insert(alertRules)
    .values({
      userId,
      key: seed.key,
      name: seed.name,
      description: seed.description,
      scope: seed.scope,
      notifySet: seed.definition.notify,
      hardSet: seed.definition.hard,
      consequence: seed.definition.consequence,
      autoClose: seed.definition.autoClose,
    })
    .onConflictDoNothing();
}

function toRule(r: typeof alertRules.$inferSelect): StoredRule {
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    description: r.description,
    scope: r.scope as StoredRule['scope'],
    enabled: r.enabled,
    definition: {
      notify: (r.notifySet as ConditionSet | null) ?? null,
      hard: (r.hardSet as ConditionSet | null) ?? null,
      consequence: r.consequence as AlertRuleDefinition['consequence'],
      autoClose: r.autoClose,
    },
  };
}

/** The person's rules of a scope, seeding the defaults first. */
export async function listRules(
  tx: Transaction,
  userId: string,
  scope?: StoredRule['scope'],
): Promise<StoredRule[]> {
  await ensureSeedRules(tx, userId);
  const rows = await tx
    .select()
    .from(alertRules)
    .where(and(eq(alertRules.userId, userId), scope ? eq(alertRules.scope, scope) : undefined))
    .orderBy(alertRules.name);
  return rows.map(toRule);
}

export async function getRule(tx: Transaction, ruleId: string): Promise<StoredRule | undefined> {
  const [r] = await tx.select().from(alertRules).where(eq(alertRules.id, ruleId));
  return r ? toRule(r) : undefined;
}

// ---------------------------------------------------------------------------
// Readings (§2)
// ---------------------------------------------------------------------------

const pct = (d: Decimal) => d.times(100).toDecimalPlaces(2).toFixed(2);

/**
 * An account's readings from its card: Books %, Invested % and Reserved %, all
 * of the broker's equity. Broker figures older than two poll intervals make
 * every reading unknown (§2); so does an account with no broker figures (the
 * built-in Paper account).
 */
export function accountReadings(
  card: AccountMonitorCard,
  now: Date,
): { readings: RuleReadings; unknownWhy?: string } {
  const asOf = card.broker.asOf ? Date.parse(card.broker.asOf) : undefined;
  if (asOf === undefined) return { readings: {}, unknownWhy: 'No broker figures for the account' };
  const staleAfter = brokerFiguresStaleAfterMs(regularSessionOpenAt(now.getTime()));
  if (now.getTime() - asOf > staleAfter)
    return {
      readings: {},
      unknownWhy: `The broker figures are ${Math.round((now.getTime() - asOf) / 60_000)} minutes old`,
    };
  const equity = card.broker.equity ? new Decimal(card.broker.equity) : undefined;
  if (!equity || equity.lte(0)) return { readings: {}, unknownWhy: 'The broker reports no equity' };
  const readings: RuleReadings = {
    books_pct: card.books.ratio ? pct(new Decimal(card.books.ratio)) : '0.00',
    reserved_pct: pct(new Decimal(card.reservations.total).div(equity)),
  };
  if (card.exposure.multiple !== null)
    readings.invested_pct = pct(new Decimal(card.exposure.multiple));
  return { readings };
}

// ---------------------------------------------------------------------------
// Stored state
// ---------------------------------------------------------------------------

interface StoredState {
  state: RuleState;
  readings: RuleReadings;
}

async function loadState(tx: Transaction, ruleId: string, subjectId: string): Promise<StoredState> {
  const [row] = await tx
    .select()
    .from(alertRuleStates)
    .where(and(eq(alertRuleStates.ruleId, ruleId), eq(alertRuleStates.subjectId, subjectId)));
  const blank: RuleState = { band: 'none', dismissed: false, noneStreak: 0 };
  if (!row) return { state: blank, readings: {} };
  return {
    state: { ...blank, ...(row.state as Partial<RuleState>), band: row.band as RuleBand },
    readings: row.readings as RuleReadings,
  };
}

async function saveState(
  tx: Transaction,
  key: { ruleId: string; subjectId: string; userId: string },
  patch: {
    state?: RuleState;
    readings?: RuleReadings;
    evaluatedAt?: Date;
    skippedAt?: Date;
    skipReason?: string | null;
  },
): Promise<void> {
  const { band, ...rest } = patch.state ?? { band: undefined };
  const set = {
    ...(patch.state ? { band, state: rest } : {}),
    ...(patch.readings ? { readings: patch.readings } : {}),
    ...(patch.evaluatedAt ? { evaluatedAt: patch.evaluatedAt } : {}),
    ...(patch.skippedAt ? { skippedAt: patch.skippedAt } : {}),
    ...(patch.skipReason !== undefined ? { skipReason: patch.skipReason } : {}),
    updatedAt: new Date(),
  };
  await tx
    .insert(alertRuleStates)
    .values({ ...key, ...set, band: band ?? 'none', state: patch.state ? rest : {} })
    .onConflictDoUpdate({ target: [alertRuleStates.ruleId, alertRuleStates.subjectId], set });
}

// ---------------------------------------------------------------------------
// Evaluation (§5)
// ---------------------------------------------------------------------------

export interface RuleSubject {
  userId: string;
  accountId: string;
  nickname: string;
  readings: RuleReadings;
  unknownWhy?: string | undefined;
}

function summaryFor(
  rule: StoredRule,
  subject: Pick<RuleSubject, 'nickname'>,
  band: IncidentBand,
  readings: RuleReadings,
): string {
  const now = readingsText(rule.definition, readings);
  if (band === 'notification') {
    return `${subject.nickname}: ${now}, past the notification line (${conditionSetText(rule.definition.notify)}). Nothing is held.`;
  }
  const held =
    rule.definition.consequence === 'hold_entries'
      ? 'New starts and new entries on this account are held until a person resolves it; exits, stops and covered calls keep running.'
      : 'Its runs are paused until a person resolves it.';
  return `${subject.nickname}: ${now}, past the hard-error line (${conditionSetText(rule.definition.hard)}). ${held}`;
}

const accountLink = (accountId: string) =>
  `/performance/accounts?account=${accountId}#account-${accountId}`;

async function runningRunsOn(tx: Transaction, accountId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: strategyRuntimes.id })
    .from(strategyRuntimes)
    .where(and(eq(strategyRuntimes.accountId, accountId), eq(strategyRuntimes.status, 'running')));
  return rows.map((r) => r.id);
}

/** Evaluates every enabled account rule for one account (§5). */
export async function evaluateAccountRules(
  tx: Transaction,
  subject: RuleSubject,
  now: Date,
): Promise<{ ruleId: string; band: RuleBand | 'skipped' }[]> {
  const out: { ruleId: string; band: RuleBand | 'skipped' }[] = [];
  for (const rule of await listRules(tx, subject.userId, 'account')) {
    if (!rule.enabled) continue;
    out.push({ ruleId: rule.id, band: await evaluateRule(tx, rule, subject, now) });
  }
  return out;
}

async function evaluateRule(
  tx: Transaction,
  rule: StoredRule,
  subject: RuleSubject,
  now: Date,
): Promise<RuleBand | 'skipped'> {
  const key = { ruleId: rule.id, subjectId: subject.accountId, userId: subject.userId };
  const stored = await loadState(tx, rule.id, subject.accountId);
  // An incident closed by hand elsewhere (or by the upgrade) is no longer open.
  if (stored.state.open && !(await isOpen(tx, stored.state.open.incidentId)))
    stored.state.open = undefined;
  const step = ruleStep(rule.definition, stored.state, subject.readings, now.getTime());
  if (step.kind === 'skip') {
    await saveState(tx, key, {
      skippedAt: now,
      skipReason: subject.unknownWhy ?? `Unknown reading: ${step.missing.join(', ')}`.slice(0, 300),
    });
    return 'skipped';
  }
  const { action } = step;
  const state = step.state;
  const readings = subject.readings;
  const holds = rule.definition.consequence === 'hold_entries';
  const details = { ruleName: rule.name, ruleKey: rule.key, readings };
  switch (action.kind) {
    case 'open': {
      const summary = summaryFor(rule, subject, action.band, readings);
      const { incidentId } = await openIncident(tx, {
        userId: subject.userId,
        kind: 'rule_alert',
        accountId: subject.accountId,
        ruleId: rule.id,
        band: action.band,
        holdsEntries: action.band === 'hard' && holds,
        summary,
        details,
        readings,
        title: `${action.band === 'hard' ? 'Hard error' : 'Notification'}: ${rule.name}`,
        link: accountLink(subject.accountId),
        pause:
          action.band === 'hard' && !holds ? await runningRunsOn(tx, subject.accountId) : undefined,
      });
      if (incidentId) {
        state.open = { incidentId, band: action.band };
        state.lastIncidentId = incidentId;
      }
      break;
    }
    case 'reopen': {
      const summary = summaryFor(rule, subject, 'hard', readings);
      const rows = await tx
        .update(executionIncidents)
        .set({
          resolvedAt: null,
          resolvedBy: null,
          resolution: null,
          band: 'hard',
          holdsEntries: holds,
          summary,
          details,
          updatedAt: now,
        })
        .where(eq(executionIncidents.id, action.incidentId))
        .returning({ id: executionIncidents.id });
      if (rows.length > 0) {
        await recordIncidentEvent(tx, {
          userId: subject.userId,
          incidentId: action.incidentId,
          kind: 'reopened',
          actor: 'system',
          readings,
          note: `Re-opened as a hard error: ${summary}`,
        });
        await tellEscalation(tx, rule, subject, action.incidentId, summary);
        state.open = { incidentId: action.incidentId, band: 'hard' };
      }
      break;
    }
    case 'escalate': {
      const summary = summaryFor(rule, subject, 'hard', readings);
      await tx
        .update(executionIncidents)
        .set({ band: 'hard', holdsEntries: holds, summary, details, updatedAt: now })
        .where(eq(executionIncidents.id, action.incidentId));
      await recordIncidentEvent(tx, {
        userId: subject.userId,
        incidentId: action.incidentId,
        kind: 'escalated',
        actor: 'system',
        readings,
        note: summary,
      });
      await tellEscalation(tx, rule, subject, action.incidentId, summary);
      break;
    }
    case 'auto_close':
      await resolveIncident(tx, {
        userId: subject.userId,
        incidentId: action.incidentId,
        by: 'system',
        event: 'auto_closed',
        readings,
        note: `Closed on its own: ${readingsText(rule.definition, readings)}, no longer past either line.`,
      });
      break;
    case 'none':
      // A still-open incident keeps showing what it reads now.
      if (state.open)
        await tx
          .update(executionIncidents)
          .set({ details })
          .where(eq(executionIncidents.id, state.open.incidentId));
      break;
  }
  await saveState(tx, key, { state, readings, evaluatedAt: now, skipReason: null });
  return step.band;
}

async function isOpen(tx: Transaction, incidentId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: executionIncidents.id })
    .from(executionIncidents)
    .where(and(eq(executionIncidents.id, incidentId), isNull(executionIncidents.resolvedAt)));
  return Boolean(row);
}

async function tellEscalation(
  tx: Transaction,
  rule: StoredRule,
  subject: RuleSubject,
  incidentId: string,
  summary: string,
) {
  await notify(tx, {
    userId: subject.userId,
    kind: 'account_alert',
    title: `Hard error: ${rule.name}`,
    body: summary,
    link: accountLink(subject.accountId),
    resourceType: 'execution_incident',
    resourceId: incidentId,
    dedupeKey: `incident_hard:${incidentId}:${new Date().toISOString()}`,
  });
}

// ---------------------------------------------------------------------------
// Resolve (§5) and the entry hold (§4)
// ---------------------------------------------------------------------------

export type RuleResolveOutcome = { kind: 'resolved' } | { kind: 'refused'; message: string };

/**
 * A person resolves a rule's incident. A Notification is dismissed: it stays
 * quiet until the band has been None twice in a row. A Hard error is judged
 * at once on the latest readings (the last stored ones when the broker's are
 * unknown); while its hard set still holds, the resolve is refused and the
 * attempt is recorded with the readings, so entries never flow while the
 * account is over the line.
 */
export async function resolveRuleIncident(
  tx: Transaction,
  input: {
    userId: string;
    incident: { id: string; ruleId: string; band: IncidentBand; accountId: string };
    note?: string | undefined;
    /** The account's readings now, from its card. */
    current: { readings: RuleReadings; unknownWhy?: string | undefined };
    now: Date;
  },
): Promise<RuleResolveOutcome> {
  const rule = await getRule(tx, input.incident.ruleId);
  const subjectId = input.incident.accountId;
  const stored = rule ? await loadState(tx, rule.id, subjectId) : undefined;
  if (rule && input.incident.band === 'hard') {
    const readings = input.current.unknownWhy ? (stored?.readings ?? {}) : input.current.readings;
    if (hardStillHolds(rule.definition, readings)) {
      const words = readingsText(rule.definition, readings);
      const message = `Still ${words}${input.current.unknownWhy ? ` (the last readings: ${input.current.unknownWhy.toLowerCase()})` : ''}, past the hard-error line (${conditionSetText(rule.definition.hard)}). Close positions or stop runs first, then resolve it.`;
      await recordIncidentEvent(tx, {
        userId: input.userId,
        incidentId: input.incident.id,
        kind: 'resolve_refused',
        actor: 'user',
        readings,
        note: input.note ? `${message} Note: ${input.note}` : message,
      });
      return { kind: 'refused', message };
    }
  }
  const readings = input.current.unknownWhy ? stored?.readings : input.current.readings;
  await resolveIncident(tx, {
    userId: input.userId,
    incidentId: input.incident.id,
    by: 'user',
    note: input.note,
    event: input.incident.band === 'notification' ? 'dismissed' : 'resolved',
    readings,
  });
  if (rule && stored) {
    const state: RuleState = {
      ...stored.state,
      open: undefined,
      dismissed: true,
      noneStreak: 0,
      // A resolved Hard error is over: a later crossing is a new incident.
      lastIncidentId: input.incident.band === 'hard' ? undefined : input.incident.id,
    };
    await saveState(tx, { ruleId: rule.id, subjectId, userId: input.userId }, { state });
  }
  return { kind: 'resolved' };
}

export interface EntryHold {
  incidentId: string;
  /** In words, for the refusal: which rule and what to do. */
  reason: string;
  openedAt: Date;
}

/**
 * The open Hard error holding an account's new entries, if one (§4): a lookup,
 * never an evaluation, so the banner, the start refusal and the order refusal
 * always agree.
 */
export async function accountEntryHold(
  tx: Transaction,
  accountId: string,
): Promise<EntryHold | null> {
  const [row] = await tx
    .select({
      id: executionIncidents.id,
      details: executionIncidents.details,
      openedAt: executionIncidents.openedAt,
    })
    .from(executionIncidents)
    .where(
      and(
        eq(executionIncidents.accountId, accountId),
        eq(executionIncidents.holdsEntries, true),
        isNull(executionIncidents.resolvedAt),
      ),
    )
    .orderBy(desc(executionIncidents.openedAt))
    .limit(1);
  if (!row) return null;
  const name = (row.details as { ruleName?: string }).ruleName ?? 'A rule';
  return {
    incidentId: row.id,
    openedAt: row.openedAt,
    reason: `Hard error "${name}" holds new entries on this account. See the incident on the account's card (incident ${row.id.slice(0, 8)}).`,
  };
}

/** One line per run per day on the hold's history: the run's entries were held (§4). */
export async function noteEntriesHeld(
  tx: Transaction,
  input: { userId: string; hold: EntryHold; runLabel: string; runtimeId: string; day: string },
): Promise<void> {
  await recordIncidentEvent(tx, {
    userId: input.userId,
    incidentId: input.hold.incidentId,
    kind: 'entries_held',
    actor: 'system',
    note: `${input.runLabel}: new entries held on ${input.day}.`,
    dedupeKey: `held:${input.runtimeId}:${input.day}`,
  });
}

/** What a held entry's send refusal says; never counted toward the rejects pause (N606). */
export const HELD_AT_SEND = 'Entries are held:';

/**
 * The send guard (§4): an Entry order on an account whose entries are held is
 * refused before it reaches the broker, unless its own risk check already
 * judged it against this hold and found it adds no exposure (a covered call).
 * Entries decided before the hold opened, and still waiting to go, are caught
 * here. Returns the refusal in words, or null when the order may go.
 */
export async function entryHoldRefusal(
  tx: Transaction,
  accountId: string,
  intentIds: readonly string[],
): Promise<string | null> {
  if (intentIds.length === 0) return null;
  const hold = await accountEntryHold(tx, accountId);
  if (!hold) return null;
  const rows = await tx
    .select({ phase: orderIntents.phase, risk: orderIntents.risk })
    .from(orderIntents)
    .where(inArray(orderIntents.id, [...intentIds]));
  const blocked = rows.some((r) => {
    if (r.phase !== 'entry') return false;
    const checks = (r.risk as { checks?: { code: string; passed: boolean }[] } | null)?.checks;
    return !checks?.some((c) => c.code === 'account_hold' && c.passed);
  });
  return blocked ? `${HELD_AT_SEND} ${hold.reason}` : null;
}
