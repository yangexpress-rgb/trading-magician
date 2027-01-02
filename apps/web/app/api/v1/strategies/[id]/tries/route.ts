import { copiedFromOf, listTries, loadStrategyRow } from '@tm/db';
import { api } from '@/lib/server/api';

export const dynamic = 'force-dynamic';

/** N1006 (ADR 0267): the strategy's tries ledger, its seen years and where it was copied from. */
export const GET = api<{ id: string }>(async (_request, { tx }, { id }) =>
  Response.json(
    await tx(async (t) => {
      await loadStrategyRow(t, id);
      const copiedFrom = await copiedFromOf(t, id);
      const source = copiedFrom ? await loadStrategyRow(t, copiedFrom).catch(() => null) : null;
      return {
        ...(await listTries(t, id)),
        copiedFrom: source ? { id: source.id, number: source.labNumber, name: source.name } : null,
      };
    }),
  ),
);
