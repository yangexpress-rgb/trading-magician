import type { getStrategy } from '@tm/db';
import { listTransitions, machineRunState, machineStays, type Transaction } from '@tm/db';
import { nyDate, tradingDaysBetween } from '@tm/domain';
import type { MachineRunView } from '@/components/strategy/machine-view';

/**
 * Each started run's machine state, transitions and stays (ADR 0124 P3a, P3b),
 * as Strategy Lab's State card and the strategy's execution page (N616) show them.
 */
export async function machineRunsOf(
  tx: Transaction,
  strategy: Awaited<ReturnType<typeof getStrategy>>,
): Promise<MachineRunView[]> {
  if (strategy.form !== 'state_machine') return [];
  const out: MachineRunView[] = [];
  for (const r of strategy.runs) {
    const m = await machineRunState(tx, r.runtimeId);
    // A state machine's own transitions (an options process writes kind `process`).
    const transitions = (await listTransitions(tx, r.runtimeId)).flatMap((t) =>
      t.kind === 'process' ? [] : [{ ...t, kind: t.kind }],
    );
    const last = m?.switches.at(-1);
    const since = m?.confirmedAt ? (last?.on ?? m.start.on) : (m?.proposal?.since ?? null);
    const stays = await machineStays(tx, r.runtimeId, nyDate(new Date()));
    out.push({
      runtimeId: r.runtimeId,
      accountName: r.accountName,
      currentStateId: m?.confirmedAt
        ? (last?.toStateId ?? m.start.stateId)
        : (m?.proposal?.stateId ?? null),
      since,
      daysInState:
        since && m?.lastDecidedOn ? tradingDaysBetween(since, m.lastDecidedOn) + 1 : null,
      lastDecidedOn: m?.lastDecidedOn ?? null,
      confirmed: m?.confirmedAt !== undefined,
      proposal: m?.proposal
        ? {
            ...m.proposal,
            legs: m.proposal.legs.map(({ symbol, side, quantity }) => ({ symbol, side, quantity })),
          }
        : null,
      transitions: transitions.map((t) => ({
        seq: t.seq,
        kind: t.kind,
        cycleId: t.cycleId,
        decidedOn: t.decidedOn,
        fromStateId: t.fromStateId,
        toStateId: t.toStateId,
        rowId: t.rowId,
        why: t.why as MachineRunView['transitions'][number]['why'],
        entered: t.entered as MachineRunView['transitions'][number]['entered'],
        outcome: t.outcome,
        rounds: t.rounds,
        completedOn: t.completedOn,
      })),
      stays: stays.map((x) => ({ ...x, returnPct: null })),
    });
  }
  return out;
}
