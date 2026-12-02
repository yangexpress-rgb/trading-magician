import type { PositionDto } from '@tm/contracts';
import { describeHolding } from './order-text';

/**
 * What the Start dialog says about positions this strategy's earlier runs
 * still hold (N477). A run manages only what it bought itself (its book is its
 * own fills, N308), so a new run never adopts an earlier run's position: the
 * dialog names each one, its run and account, and says so plainly, instead of
 * leaving it stranded silently.
 */
export interface StartPositions {
  /** The summary row: "None", or each holding with where it sits. */
  summary: string;
  /** Shown as a warning when anything is held: the new run will not manage these. */
  notice: string | null;
}

export function startPositions(all: readonly PositionDto[], strategyId: string): StartPositions {
  const mine = all.filter((p) => p.strategyId === strategyId && Number(p.quantity) !== 0);
  if (mine.length === 0) return { summary: 'None', notice: null };
  const line = (p: PositionDto) =>
    `${p.symbol} ${describeHolding(p.quantity).toLowerCase()} (${
      p.runtimeStatus === 'stopped' ? 'an earlier, stopped run' : `its ${p.runtimeStatus} run`
    } on ${p.accountName})`;
  const summary = mine.map(line).join(', ');
  // Only a stopped run's holdings are left without a run managing them.
  const left = mine.filter((p) => p.runtimeStatus === 'stopped');
  const names = left.map((p) => `${p.symbol} ${describeHolding(p.quantity).toLowerCase()}`);
  const last = names.at(-1) ?? '';
  const list = names.length === 1 ? last : `${names.slice(0, -1).join(', ')} and ${last}`;
  const one = left.length === 1;
  const notice =
    left.length === 0
      ? null
      : `The new run will not manage ${one ? 'this position' : 'these positions'}: ${list}. ` +
        `${one ? 'It stays' : 'They stay'} with the earlier, stopped run, and the new run's Exit, stops and sizing see only what the new run buys itself. ` +
        `Close ${one ? 'it' : 'them'} by hand from Orders › Positions, before or after starting.`;
  return { summary, notice };
}
