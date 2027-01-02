import { WHAT_IF_FROM, WHAT_IF_TO } from '@tm/backtest';
import { startBacktestRequest, type StartWhatIfRequest } from '@tm/contracts';
import {
  copiedFromOf,
  insertWhatIf,
  listTries,
  loadStrategyRow,
  whatIfProblem,
  type Transaction,
} from '@tm/db';
import { HttpError } from './api-errors';
import { queueBacktest } from './backtest-start';

/** The capital both runs of a "What if" use unless the owner names one. */
export const WHAT_IF_CAPITAL = '100000';

const kindOf = (definition: unknown) => {
  const d = definition as { kind?: string; trade?: { kind?: string } } | null;
  return d?.kind ?? d?.trade?.kind ?? 'rules';
};

/**
 * N1006 (ADR 0267): starts a "What if": the copy `candidateId` against the strategy it states a
 * change to. Both are run once as whole runs over WHAT_IF_FROM..WHAT_IF_TO (sealed years are
 * never read), in one transaction, and the try is counted in the ledger now, whatever it scores.
 */
export async function queueWhatIf(
  tx: Transaction,
  userId: string,
  candidateId: string,
  asked: StartWhatIfRequest,
  now = new Date(),
) {
  const baseId = asked.baseStrategyId ?? (await copiedFromOf(tx, candidateId));
  if (!baseId)
    throw new HttpError('bad_request', 'Some fields need attention', [
      {
        path: ['baseStrategyId'],
        message: 'Name the strategy this copy is tried against: it was not made as a copy',
      },
    ]);
  const [base, candidate] = [
    await loadStrategyRow(tx, baseId),
    await loadStrategyRow(tx, candidateId),
  ];
  const problem = whatIfProblem({
    baseId,
    candidateId,
    baseKind: kindOf(base.draftDefinition),
    candidateKind: kindOf(candidate.draftDefinition),
  });
  if (problem) throw new HttpError('bad_request', problem);
  const inputs = startBacktestRequest.parse({
    from: WHAT_IF_FROM,
    to: WHAT_IF_TO,
    initialCapital: asked.initialCapital ?? WHAT_IF_CAPITAL,
  });
  const baseRun = await queueBacktest(tx, userId, baseId, inputs, now);
  const candidateRun = await queueBacktest(tx, userId, candidateId, inputs, now);
  const tryId = await insertWhatIf(tx, userId, {
    baseStrategyId: baseId,
    baseVersionId: baseRun.versionId,
    baseRunId: baseRun.id,
    candidateStrategyId: candidateId,
    candidateVersionId: candidateRun.versionId,
    candidateRunId: candidateRun.id,
    change: asked.change,
  });
  const ledger = await listTries(tx, candidateId);
  return { tryId, ledger };
}
