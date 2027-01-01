import type { getStrategy } from '@tm/db';
import { volTargetRunState, type Transaction } from '@tm/db';
import type { VolTargetRunView } from '@/components/strategy/vol-target-view';

/** Each started run's newest reading and rebalance, for the vol-target page (N994). */
export async function volTargetRunsOf(
  tx: Transaction,
  strategy: Awaited<ReturnType<typeof getStrategy>>,
): Promise<VolTargetRunView[]> {
  if (strategy.form !== 'vol_target') return [];
  const out: VolTargetRunView[] = [];
  for (const r of strategy.runs) {
    const v = await volTargetRunState(tx, r.runtimeId);
    out.push({
      runtimeId: r.runtimeId,
      accountName: r.accountName,
      latestLine: v?.latest?.line ?? null,
      latestOn: v?.latest?.on ?? null,
      heldLine: v?.held?.line ?? null,
      heldOn: v?.held?.on ?? null,
      lastOutcome: v?.lastOutcome ?? null,
      rebalancing: v?.active !== undefined,
    });
  }
  return out;
}
