import {
  brokerFiguresStaleAfterMs,
  nyDate,
  RULE_READING_TEXT,
  readingsUsed,
  ALL_SEED_RULES,
  seedRuleFor,
  type ReadingSource,
  type RuleScope,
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
import { isPlatformAdmin } from './admin';
import type { Transaction } from './client';
import { openIncident, recordIncidentEvent, resolveIncident } from './incidents';
import { notify, type NotificationKind } from './notifications';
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
  scope: RuleScope;
  definition: AlertRuleDefinition;
  enabled: boolean;
}

/** The source a rule's readings come from; a rule reads one source (§5). */
export function ruleSource(rule: Pick<StoredRule, 'definition'>): ReadingSource | undefined {
  const used = readingsUsed(rule.definition);
  const sources = new Set(used.map((r) => RULE_READING_TEXT[r].source));
  return sources.size === 1 ? [...sources][0] : undefined;
}

/**
 * The seed rules, inserted once per person with the default thresholds (§2,
 * §6; step 5 adds the group 1 conversions). Only the missing ones are
 * inserted, so a person's edits stay; system rules go to the platform admin.
 */
export async function ensureSeedRules(tx: Transaction, userId: string): Promise<void> {
  const have = new Set(
    (
      await tx.select({ key: alertRules.key }).from(alertRules).where(eq(alertRules.userId, userId))
    ).map((r) => r.key),
  );
  let missing = ALL_SEED_RULES.filter((r) => !have.has(r.key));
  if (missing.some((r) => r.adminOnly) && !(await isPlatformAdmin(tx)))
    missing = missing.filter((r) => !r.adminOnly);
  if (missing.length === 0) return;
  await tx
    .insert(alertRules)
    .values(
      missing.map((seed) => ({
        userId,
        key: seed.key,
        name: seed.name,
        description: seed.description,
        scope: seed.scope,
        notifySet: seed.definition.notify,
        hardSet: seed.definition.hard,
        consequence: seed.definition.consequence,
        autoClose: seed.definition.autoClose,
      })),
    )
    .onConflictDoNothing();
}

/** A person's own words stay; words a seed had before and nobody edited are the seed's of today. */
function currentDescription(key: string, stored: string): string {
  const seed = seedRuleFor(key);
  return seed?.formerDescriptions?.includes(stored) ? seed.description : stored;
}

function toRule(r: typeof alertRules.$inferSelect): StoredRule {
  return {
    id: r.id,
    key: r.key,
    name: r.name,
    description: currentDescription(r.key, r.description),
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

/** A rule judged in code (group 2; N614): its id for the incident, and its "held for" time. */
export interface CodeRule {
  ruleId: string | undefined;
  /** The Hard set's duration, or the seed's when the person has none yet. */
  durationMs: number;
}

/**
 * The person's copy of a rule the code judges (a safety pause), read on each
 * pass: the incident it opens names the rule, and its duration is the one the
 * person set (inventory group 2; D4, D5).
 */
export async function codeRule(tx: Transaction, userId: string, key: string): Promise<CodeRule> {
  const seed = seedRuleFor(key);
  const fallback = (seed?.definition.hard?.durationSec ?? 0) * 1000;
  let [row] = await tx
    .select({ id: alertRules.id, hardSet: alertRules.hardSet })
    .from(alertRules)
    .where(and(eq(alertRules.userId, userId), eq(alertRules.key, key)));
  if (!row) {
    await ensureSeedRules(tx, userId);
    [row] = await tx
      .select({ id: alertRules.id, hardSet: alertRules.hardSet })
      .from(alertRules)
      .where(and(eq(alertRules.userId, userId), eq(alertRules.key, key)));
  }
  const set = row?.hardSet as ConditionSet | null | undefined;
  return {
    ruleId: row?.id,
    durationMs: set?.durationSec !== undefined ? set.durationSec * 1000 : fallback,
  };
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
  // A halted account's orders were canceled: nothing is short (1.2).
  if (card.halt) readings.shortfall_usd = '0.00';
  else if (card.coverage.verdict !== 'unknown')
    readings.shortfall_usd = new Decimal(card.coverage.shortBy).toFixed(2);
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
  scope: RuleScope;
  /** The account, run, platform or feed judged; the person for a system rule. */
  subjectId: string;
  /** Who it is, in words: "Alpaca paper ••••4BD4", a strategy's name. */
  label: string;
  /** The account the incident belongs to, and whose entries a hold would hold. */
  accountId?: string | undefined;
  runtimeId?: string | undefined;
  /** Where its notification leads. */
  link: string;
  readings: RuleReadings;
  unknownWhy?: string | undefined;
  /** More about what was found, added to an opening summary. */
  detail?: string | undefined;
}

/** An account as a rule subject, from its card (§2). */
export function accountSubject(card: AccountMonitorCard, userId: string, now: Date): RuleSubject {
  const names = card.coverage.tail.map((t) => t.label);
  return {
    userId,
    scope: 'account',
    subjectId: card.accountId,
    label: card.nickname,
    accountId: card.accountId,
    link: accountLink(card.accountId),
    detail:
      card.coverage.verdict === 'short' && names.length > 0
        ? `The last orders to go are ${names.join(', ')}.`
        : undefined,
    ...accountReadings(card, now),
  };
}

function summaryFor(
  rule: StoredRule,
  subject: Pick<RuleSubject, 'label' | 'detail'>,
  band: IncidentBand,
  readings: RuleReadings,
): string {
  const now = readingsText(rule.definition, readings);
  const more = subject.detail ? ` ${subject.detail}` : '';
  if (band === 'notification') {
    return `${subject.label}: ${now}, past the notification line (${conditionSetText(rule.definition.notify)}).${more} Nothing is held.`;
  }
  const held =
    rule.definition.consequence === 'hold_entries'
      ? 'New starts and new entries on this account are held until a person resolves it; exits, stops and covered calls keep running.'
      : 'Its runs are paused until a person resolves it.';
  return `${subject.label}: ${now}, past the hard-error line (${conditionSetText(rule.definition.hard)}).${more} ${held}`;
}

export const accountLink = (accountId: string) =>
  `/performance/accounts?account=${accountId}#account-${accountId}`;

async function runningRunsOn(tx: Transaction, accountId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: strategyRuntimes.id })
    .from(strategyRuntimes)
    .where(and(eq(strategyRuntimes.accountId, accountId), eq(strategyRuntimes.status, 'running')));
  return rows.map((r) => r.id);
}

/** Evaluates every enabled account rule on the broker figures for one account (§5). */
export async function evaluateAccountRules(
  tx: Transaction,
  subject: RuleSubject,
  now: Date,
): Promise<{ ruleId: string; band: RuleBand | 'skipped' }[]> {
  return evaluateRules(tx, subject, 'account_figures', now);
}

/**
 * Evaluates the person's enabled rules of the subject's scope that read this
 * source (§5): each source reports on its own clock, so a rule is judged when
 * the source of its readings reports.
 */
export async function evaluateRules(
  tx: Transaction,
  subject: RuleSubject,
  source: ReadingSource,
  now: Date,
  /**
   * N647: judge only the rules whose every reading is supplied, leaving the
   * others untouched (a source that reports one reading at a time).
   */
  opts: { onlySupplied?: boolean } = {},
): Promise<{ ruleId: string; band: RuleBand | 'skipped' }[]> {
  const out: { ruleId: string; band: RuleBand | 'skipped' }[] = [];
  for (const rule of await listRules(tx, subject.userId, subject.scope)) {
    if (!rule.enabled || ruleSource(rule) !== source) continue;
    if (
      opts.onlySupplied &&
      readingsUsed(rule.definition).some((r) => subject.readings[r] === undefined)
    )
      continue;
    out.push({ ruleId: rule.id, band: await evaluateRule(tx, rule, subject, now) });
  }
  return out;
}

function notificationKindOf(rule: StoredRule): NotificationKind {
  return (seedRuleFor(rule.key)?.notificationKind ?? 'account_alert') as NotificationKind;
}

async function evaluateRule(
  tx: Transaction,
  rule: StoredRule,
  subject: RuleSubject,
  now: Date,
): Promise<RuleBand | 'skipped'> {
  const key = { ruleId: rule.id, subjectId: subject.subjectId, userId: subject.userId };
  const stored = await loadState(tx, rule.id, subject.subjectId);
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
  const pauseFor = async () =>
    subject.runtimeId
      ? [subject.runtimeId]
      : subject.accountId
        ? await runningRunsOn(tx, subject.accountId)
        : [];
  switch (action.kind) {
    case 'open': {
      const summary = summaryFor(rule, subject, action.band, readings);
      const { incidentId } = await openIncident(tx, {
        userId: subject.userId,
        kind: 'rule_alert',
        accountId: subject.accountId,
        runtimeId: subject.runtimeId,
        subjectId: subject.subjectId,
        ruleId: rule.id,
        band: action.band,
        holdsEntries: action.band === 'hard' && holds && Boolean(subject.accountId),
        summary,
        details,
        readings,
        title: `${action.band === 'hard' ? 'Hard error' : 'Notification'}: ${rule.name}`,
        link: subject.link,
        notificationKind: notificationKindOf(rule),
        pause: action.band === 'hard' && !holds ? await pauseFor() : undefined,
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
          holdsEntries: holds && Boolean(subject.accountId),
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
        .set({
          band: 'hard',
          holdsEntries: holds && Boolean(subject.accountId),
          summary,
          details,
          updatedAt: now,
        })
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
      await tellReturn(tx, rule, subject, action.incidentId);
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
    kind: notificationKindOf(rule),
    title: `Hard error: ${rule.name}`,
    body: summary,
    link: subject.link,
    resourceType: 'execution_incident',
    resourceId: incidentId,
    dedupeKey: `incident_hard:${incidentId}:${new Date().toISOString()}`,
  });
}

/** A rule that says so tells the person once that its condition has passed (N810). */
async function tellReturn(
  tx: Transaction,
  rule: StoredRule,
  subject: RuleSubject,
  incidentId: string,
) {
  const title = seedRuleFor(rule.key)?.returnNotice;
  if (!title) return;
  await notify(tx, {
    userId: subject.userId,
    kind: notificationKindOf(rule),
    title,
    body: subject.detail ?? '',
    link: subject.link,
    resourceType: 'execution_incident',
    resourceId: incidentId,
    dedupeKey: `incident_closed:${incidentId}`,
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
    incident: { id: string; ruleId: string; band: IncidentBand; subjectId: string };
    note?: string | undefined;
    /** The account's readings now, from its card. */
    current: { readings: RuleReadings; unknownWhy?: string | undefined };
    now: Date;
  },
): Promise<RuleResolveOutcome> {
  const rule = await getRule(tx, input.incident.ruleId);
  const subjectId = input.incident.subjectId;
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
  now: Date = new Date(),
): Promise<EntryHold | null> {
  const rows = await tx
    .select({
      id: executionIncidents.id,
      kind: executionIncidents.kind,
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
    .orderBy(desc(executionIncidents.openedAt));
  // N781: a daily-loss hold ends with its New York day, even before its incident is closed.
  const today = nyDate(now);
  const row = rows.find(
    (r) =>
      r.kind !== 'account_daily_loss' ||
      (r.details as { sessionDate?: string }).sessionDate === today,
  );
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
