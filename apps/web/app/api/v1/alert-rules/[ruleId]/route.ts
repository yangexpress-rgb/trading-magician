import { updateAlertRuleRequest } from '@tm/contracts';
import { RuleEditError, ruleSettings, updateRule } from '@tm/db';
import { api, errorResponse, readJson } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A person edits one of their rules (brief v0.2 §3; N612, ADR 0162): future
 * evaluations change, open incidents don't, and the edit is audit-logged.
 */
export const PATCH = api<{ ruleId: string }>(async (request, { tx, userId }, { ruleId }) => {
  if (!UUID.test(ruleId)) return errorResponse('not_found', 'No such rule');
  const edit = await readJson(request, updateAlertRuleRequest);
  try {
    return Response.json(
      await tx(async (t) => {
        await updateRule(t, { userId, ruleId, edit });
        return ruleSettings(t, userId);
      }),
    );
  } catch (e) {
    if (e instanceof RuleEditError) return errorResponse('bad_request', e.message);
    throw e;
  }
});
