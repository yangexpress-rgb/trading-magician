import {
  BUILT_IN_RULES,
  conditionSetText,
  RULE_READING_TEXT,
  RULE_READINGS,
  readingsUsed,
  seedRuleFor,
  type ConditionSet,
  type ReadingInfo,
} from '@tm/domain';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { evaluateAccountRulesNow } from './account-monitor';
import { listRules, ruleSource, type StoredRule } from './alert-rules';
import { recordAudit } from './audit';
import type { Transaction } from './client';
import { OrderError } from './orders';
import { alertRules, executionIncidents, tradingAccounts } from './schema';

/**
 * Settings › Errors and notifications (error rules brief v0.2 §3, step 4;
 * N612, ADR 0162): the person's rules with their bands as sentences, the
 * built-ins that stay in code, and the edit. An edit changes future
 * evaluations only (it never rewrites an open incident), is audit-logged with
 * the rule before and after, and the person's accounts are judged at once on
 * the stored figures (§5).
 */

/** An edit the rule can't take, in words (422). */
export class RuleEditError extends Error {}

/** The shortest and longest "held for" a safety pause may be given (N614). */
export const CODE_RULE_DURATION = { minSec: 10, maxSec: 3_600 } as const;

/**
 * A rule judged in code keeps its conditions, consequence and auto-close, and
 * stays on: only its name, description and (where the code reads it) its Hard
 * set's duration take the edit (inventory group 2; D4, D5).
 */
function codeDrivenEdit(before: typeof alertRules.$inferSelect, edit: RuleEdit): RuleEdit {
  const code = seedRuleFor(before.key)?.codeDriven;
  if (!code) return edit;
  const hard = (before.hardSet as ConditionSet | null) ?? null;
  let next = hard;
  if (code.editable === 'duration' && hard) {
    const sec = edit.hard?.durationSec ?? hard.durationSec ?? 0;
    if (sec < CODE_RULE_DURATION.minSec || sec > CODE_RULE_DURATION.maxSec)
      throw new RuleEditError(
        `Held for must be between ${CODE_RULE_DURATION.minSec} seconds and ${CODE_RULE_DURATION.maxSec / 60} minutes.`,
      );
    next = { ...hard, durationSec: sec };
  }
  return {
    name: edit.name,
    description: edit.description,
    enabled: true,
    autoClose: before.autoClose,
    consequence: before.consequence as RuleEdit['consequence'],
    notify: (before.notifySet as ConditionSet | null) ?? null,
    hard: next,
  };
}

export interface RuleSettingsRow {
  id: string;
  key: string;
  name: string;
  description: string;
  scope: StoredRule['scope'];
  watches: string;
  /** Judged in code (a safety pause, N614): what may be edited, and its resume terms. */
  codeDriven: { editable: 'duration' | 'none'; resumeTerms: string | null } | null;
  enabled: boolean;
  autoClose: boolean;
  consequence: 'hold_entries' | 'pause_runs';
  notify: ConditionSet | null;
  hard: ConditionSet | null;
  notifyText: string | null;
  hardText: string | null;
  openIncidents: number;
  updatedAt: string;
}

export interface RuleSettings {
  rules: RuleSettingsRow[];
  builtIns: typeof BUILT_IN_RULES;
  readings: ({ id: (typeof RULE_READINGS)[number] } & ReadingInfo)[];
}

export interface RuleEdit {
  name: string;
  description: string;
  enabled: boolean;
  autoClose: boolean;
  consequence: 'hold_entries' | 'pause_runs';
  notify: ConditionSet | null;
  hard: ConditionSet | null;
}

/** A set as stored: a zero duration is no duration. */
function normalSet(set: ConditionSet | null): ConditionSet | null {
  if (!set) return null;
  return {
    conditions: set.conditions.map((c) => ({ reading: c.reading, op: c.op, value: c.value })),
    ...(set.durationSec ? { durationSec: set.durationSec } : {}),
  };
}

const SCOPE_WORDS: Record<StoredRule['scope'], string> = {
  account: 'Watches each of your broker accounts.',
  run: 'Watches each running strategy.',
  system: 'Watches the whole app.',
};

export async function ruleSettings(tx: Transaction, userId: string): Promise<RuleSettings> {
  const rules = await listRules(tx, userId);
  const open = await tx
    .select({ ruleId: executionIncidents.ruleId, n: sql<number>`count(*)::int` })
    .from(executionIncidents)
    .where(isNull(executionIncidents.resolvedAt))
    .groupBy(executionIncidents.ruleId);
  const openBy = new Map(open.map((o) => [o.ruleId, o.n]));
  const updated = await tx
    .select({ id: alertRules.id, updatedAt: alertRules.updatedAt })
    .from(alertRules)
    .where(eq(alertRules.userId, userId));
  const updatedBy = new Map(updated.map((u) => [u.id, u.updatedAt.toISOString()]));
  return {
    rules: rules.map((r) => ({
      id: r.id,
      key: r.key,
      name: r.name,
      description: r.description,
      scope: r.scope,
      watches: seedRuleFor(r.key)?.watches ?? SCOPE_WORDS[r.scope],
      codeDriven: seedRuleFor(r.key)?.codeDriven ?? null,
      enabled: r.enabled,
      autoClose: r.definition.autoClose,
      consequence: r.definition.consequence,
      notify: r.definition.notify,
      hard: r.definition.hard,
      notifyText: conditionSetText(r.definition.notify),
      hardText: conditionSetText(r.definition.hard),
      openIncidents: openBy.get(r.id) ?? 0,
      updatedAt: updatedBy.get(r.id) ?? new Date(0).toISOString(),
    })),
    builtIns: BUILT_IN_RULES,
    readings: RULE_READINGS.map((id) => ({ id, ...RULE_READING_TEXT[id] })),
  };
}

/**
 * Saves a person's edit of one of their rules (§3). The audit entry holds the
 * rule before and after; open incidents keep their band and text, and the
 * next evaluation (run at once for each of the person's accounts) judges them
 * on the new conditions, the rule's auto-close deciding a band that no longer
 * matches.
 */
export async function updateRule(
  tx: Transaction,
  input: { userId: string; ruleId: string; edit: RuleEdit; now?: Date },
): Promise<void> {
  const [before] = await tx
    .select()
    .from(alertRules)
    .where(and(eq(alertRules.id, input.ruleId), eq(alertRules.userId, input.userId)));
  if (!before) throw new OrderError('not_found', 'No such rule');
  const e = codeDrivenEdit(before, input.edit);
  // A rule reads one source, the one it was seeded on (§5): its readings
  // arrive together on that source's clock. A system rule notifies only.
  const source = ruleSource({
    definition: {
      notify: before.notifySet as ConditionSet | null,
      hard: before.hardSet as ConditionSet | null,
      consequence: 'hold_entries',
      autoClose: false,
    },
  });
  const used = readingsUsed({
    notify: e.notify,
    hard: e.hard,
    consequence: e.consequence,
    autoClose: false,
  });
  const off = used.filter((r) => RULE_READING_TEXT[r].source !== source);
  if (off.length > 0)
    throw new RuleEditError(
      `${off.map((r) => RULE_READING_TEXT[r].name).join(', ')} can't be read by this rule: its readings come from another check.`,
    );
  if (before.scope === 'system' && e.hard)
    throw new RuleEditError('A system rule can only notify.');
  const after = {
    name: e.name,
    description: e.description,
    enabled: e.enabled,
    autoClose: e.autoClose,
    consequence: e.consequence,
    notifySet: normalSet(e.notify),
    hardSet: normalSet(e.hard),
  };
  await tx
    .update(alertRules)
    .set({ ...after, updatedAt: input.now ?? new Date() })
    .where(eq(alertRules.id, before.id));
  const snapshot = (r: typeof after) => ({
    name: r.name,
    description: r.description,
    enabled: r.enabled,
    autoClose: r.autoClose,
    consequence: r.consequence,
    notify: r.notifySet,
    hard: r.hardSet,
  });
  await recordAudit(tx, {
    userId: input.userId,
    actorType: 'user',
    action: 'alert_rule.updated',
    resourceType: 'alert_rule',
    resourceId: before.id,
    context: {
      key: before.key,
      before: snapshot({
        name: before.name,
        description: before.description,
        enabled: before.enabled,
        autoClose: before.autoClose,
        consequence: before.consequence as RuleEdit['consequence'],
        notifySet: (before.notifySet as ConditionSet | null) ?? null,
        hardSet: (before.hardSet as ConditionSet | null) ?? null,
      }),
      after: snapshot(after),
    },
  });
  // §5: a rule edit is judged at once, from the latest stored broker figures.
  if (before.scope === 'account') {
    const accounts = await tx
      .select({ id: tradingAccounts.id })
      .from(tradingAccounts)
      .where(and(eq(tradingAccounts.userId, input.userId), eq(tradingAccounts.isActive, true)));
    for (const a of accounts)
      await evaluateAccountRulesNow(tx, {
        userId: input.userId,
        accountId: a.id,
        ...(input.now ? { now: input.now } : {}),
      });
  }
}
