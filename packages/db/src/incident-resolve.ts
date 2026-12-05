import { eq } from 'drizzle-orm';
import { accountCard } from './account-monitor';
import { accountReadings, resolveRuleIncident, type RuleResolveOutcome } from './alert-rules';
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
      ruleId: executionIncidents.ruleId,
      band: executionIncidents.band,
      accountId: executionIncidents.accountId,
      resolvedAt: executionIncidents.resolvedAt,
    })
    .from(executionIncidents)
    .where(eq(executionIncidents.id, input.incidentId));
  if (!row || row.resolvedAt) throw new OrderError('not_found', 'This incident is not open');
  if (!row.ruleId || !row.band || !row.accountId) {
    await resolveIncident(tx, {
      userId: input.userId,
      incidentId: row.id,
      by: 'user',
      note: input.note,
    });
    return { kind: 'resolved' };
  }
  const card = await accountCard(tx, row.accountId, now);
  const current = card ? accountReadings(card, now) : { readings: {}, unknownWhy: 'No account' };
  return resolveRuleIncident(tx, {
    userId: input.userId,
    incident: {
      id: row.id,
      ruleId: row.ruleId,
      band: row.band as 'notification' | 'hard',
      accountId: row.accountId,
    },
    note: input.note,
    current,
    now,
  });
}
