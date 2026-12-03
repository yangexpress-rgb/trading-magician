import { accountAdjustmentInput } from '@tm/contracts';
import { AdjustmentRefusedError, listAccountAdjustments, recordAccountAdjustment } from '@tm/db';
import { api, HttpError, readJson } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/**
 * Corrections to an account's starting figure (N542, ADR 0149): money that
 * moved at the broker outside the app's ledger. Owner only (row security);
 * each one is dated, labelled and listed on the account card.
 */
export const GET = api<{ accountId: string }>(async (_request, { tx }, { accountId }) =>
  Response.json(await tx((t) => listAccountAdjustments(t, accountId))),
);

export const POST = api<{ accountId: string }>(async (request, { userId, tx }, { accountId }) => {
  const body = await readJson(request, accountAdjustmentInput);
  try {
    const row = await tx((t) =>
      recordAccountAdjustment(t, {
        userId,
        accountId,
        effectiveDate: body.effectiveDate,
        amount: body.amount,
        label: body.label,
      }),
    );
    return Response.json(row, { status: 201 });
  } catch (e) {
    if (e instanceof AdjustmentRefusedError) {
      throw new HttpError('bad_request', e.message);
    }
    throw e;
  }
});
