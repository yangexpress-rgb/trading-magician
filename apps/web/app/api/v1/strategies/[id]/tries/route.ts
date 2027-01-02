import { recordTryRequest } from '@tm/contracts';
import { copiedFromOf, listTries, loadStrategyRow, recordStudyTry, type Transaction } from '@tm/db';
import { api, readJson } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

async function ledgerOf(t: Transaction, id: string) {
  const copiedFrom = await copiedFromOf(t, id);
  const source = copiedFrom ? await loadStrategyRow(t, copiedFrom).catch(() => null) : null;
  return {
    ...(await listTries(t, id)),
    copiedFrom: source ? { id: source.id, number: source.labNumber, name: source.name } : null,
  };
}

/** N1006 (ADR 0267): the strategy's tries ledger, its seen years and where it was copied from. */
export const GET = api<{ id: string }>(async (_request, { tx }, { id }) =>
  Response.json(
    await tx(async (t) => {
      await loadStrategyRow(t, id);
      return ledgerOf(t, id);
    }),
  ),
);

/**
 * N1006: enters a try or a diagnosis look made outside the app (a study, or runs on a scratch
 * copy) in the strategy's ledger by hand, with the years it read and its outcome.
 */
export const POST = api<{ id: string }>(async (request, { tx, userId }, { id }) => {
  const asked = await readJson(request, recordTryRequest);
  return Response.json(
    await tx(async (t) => {
      await loadStrategyRow(t, id);
      const tryId = await recordStudyTry(t, userId, { baseStrategyId: id, ...asked });
      return { tryId, ledger: await ledgerOf(t, id) };
    }),
    { status: 201 },
  );
});
