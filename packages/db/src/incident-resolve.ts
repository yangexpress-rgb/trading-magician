import { eq } from 'drizzle-orm';
import { accountCard } from './account-monitor';
import {
  accountReadings,
  getRule,
  resolveRuleIncident,
  ruleSource,
  type RuleResolveOutcome,
} from './alert-rules';
import type { Transaction } from './client';
import { resolveIncident } from './incidents';
import { OrderError } from './orders';
import { executionIncidents } from './schema';

/**
 * A person marks an incident resolved (§8.5; brief v0.2 §5). A rule's incident
 * follows its rule: a Notification is dismissed, and a Hard error is judged on
 * the account's latest readings first, refused (and recorded) while it still
 * holds. Every other incident resolves as before.
 */
export async function resolveIncidentByUser(
  tx: Transaction,
  input: { userId: string; incidentId: string; note?: string | undefined; now?: Date },
): Promise<RuleResolveOutcome> {
  const now = input.now ?? new Date();
  const [row] = await tx
    .select({
      id: executionIncidents.id,
      kind: executionIncidents.kind,
      ruleId: executionIncidents.ruleId,
      band: executionIncidents.band,
      accountId: executionIncidents.accountId,
      subjectId: executionIncidents.subjectId,
      resolvedAt: executionIncidents.resolvedAt,
    })
    .from(executionIncidents)
    .where(eq(executionIncidents.id, input.incidentId));
  if (!row || row.resolvedAt) throw new OrderError('not_found', 'This incident is not open');
  const subjectId = row.subjectId ?? row.accountId;
  // A safety pause's incident names its rule (N614) but resolves as before.
  if (row.kind !== 'rule_alert' || !row.ruleId || !row.band || !subjectId) {
    await resolveIncident(tx, {
      userId: input.userId,
      incidentId: row.id,
      by: 'user',
      note: input.note,
    });
    return { kind: 'resolved' };
  }
  // Broker-figure rules judge the account now; other sources only report on
  // their own clock, so their last stored readings stand.
  const rule = await getRule(tx, row.ruleId);
  const card =
    rule && ruleSource(rule) === 'account_figures' && row.accountId
      ? await accountCard(tx, row.accountId, now)
      : undefined;
  const current = card
    ? accountReadings(card, now)
    : { readings: {}, unknownWhy: 'Readings come with the next check' };
  return resolveRuleIncident(tx, {
    userId: input.userId,
    incident: {
      id: row.id,
      ruleId: row.ruleId,
      band: row.band as 'notification' | 'hard',
      subjectId,
    },
    note: input.note,
    current,
    now,
  });
}
