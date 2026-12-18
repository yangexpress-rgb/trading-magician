import { startGuardsFor, validateStoredStrategy } from '@tm/db';
import { initialCapitalProblem, normaliseCapital } from '@tm/domain';
import { HttpError } from '@/lib/server/api-errors';
import { api } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/** Validates the saved draft against the tenant's current accounts and feeds (§6.10), including
 * whether the latest back test matches it (§7.4). With `?accountId=`, it checks the rules as a run
 * on that account, as Start does, so the Start dialog shows that account's warnings (N398). With
 * `?capital=`, it checks them at that initial capital, as a Start that changes it would (N535). */
export const POST = api<{ id: string }>(async (request, { tx }, { id }) => {
  const params = new URL(request.url).searchParams;
  const accountId = params.get('accountId') ?? undefined;
  // With `?capital=`, the rules as a Start at that initial capital writes them back (N535).
  const raw = params.get('capital') ?? undefined;
  if (raw !== undefined && initialCapitalProblem(raw)) {
    throw new HttpError('bad_request', 'Some fields need attention', [
      { path: ['capital'], message: initialCapitalProblem(raw) ?? '' },
    ]);
  }
  const capital = raw === undefined ? undefined : normaliseCapital(raw);
  const { validation, definitionHash, backtest, startGuards } = await tx(async (t) => ({
    ...(await validateStoredStrategy(t, id, accountId, capital)),
    // N781: the account budget and daily loss limit rule, for the Start dialog's checklist.
    startGuards: accountId ? await startGuardsFor(t, id, accountId, capital) : null,
  }));
  return Response.json({ ...validation, definitionHash, latestBacktest: backtest, startGuards });
});
