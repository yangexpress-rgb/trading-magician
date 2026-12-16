import { blockTitle, processBlocks, type StrategyDefinition } from '@tm/domain';
import type { MachineRunState, ProcessRunState } from './runtime';

/**
 * A run's state in plain words, with when it began (mobile cockpit brief v0.2
 * §2.3, §3): the phone's Home shows it on each running strategy's card. A
 * state-machine run names its state; an options process its current block;
 * any other run where its latest cycle is.
 */
export interface RunStateLine {
  label: string;
  /** ISO time or session date it began; null when unknown. */
  since: string | null;
}

export interface RunStateInput {
  status: 'running' | 'paused' | 'stopped';
  awaitingConfirmation: boolean;
  startedAt: string;
  stoppedAt: string | null;
  definition: StrategyDefinition | null;
  machine: MachineRunState | undefined;
  process: ProcessRunState | undefined;
  /** The run's newest cycle, if any. */
  latestCycle: {
    status: string;
    entryTriggeredAt: string;
    positionOpenedAt: string | null;
    closedAt: string | null;
  } | null;
}

export function runStateLine(r: RunStateInput): RunStateLine {
  if (r.status === 'stopped') return { label: 'Stopped', since: r.stoppedAt };
  if (r.status === 'paused') return { label: 'Paused', since: null };
  if (r.awaitingConfirmation)
    return { label: 'Waiting for you to confirm Start', since: r.startedAt };

  // A state-machine definition (ADR 0124) names its states.
  const states = (r.definition as { machine?: { states?: { id: string; name: string }[] } } | null)
    ?.machine?.states;
  if (r.machine && states) {
    const last = r.machine.switches.at(-1);
    const id = last?.toStateId ?? r.machine.start.stateId;
    const name = states.find((s) => s.id === id)?.name ?? 'Unknown state';
    return { label: `In ${name}`, since: last?.on ?? r.machine.startedOn ?? r.machine.start.on };
  }

  if (r.process && r.definition?.process) {
    if (r.process.endedReason) return { label: 'Ended', since: null };
    const blocks = processBlocks(r.definition);
    const live = r.process.tracks.filter((t) => !t.ended);
    // N734: every unit waits for the Entry conditions.
    if (live.length > 0 && live.every((t) => t.waiting))
      return {
        label: 'Waiting for Entry conditions',
        since:
          live
            .map((t) => t.since)
            .sort()
            .at(-1) ?? null,
      };
    const at = [...new Set(live.map((t) => t.blockId))];
    if (at.length === 1) {
      const b = blocks.find((x) => x.block.id === at[0]);
      const newest =
        live
          .map((t) => t.since)
          .sort()
          .at(-1) ?? null;
      return {
        label: b ? `Block ${b.index + 1}: ${blockTitle(b)}` : 'In a block',
        since: newest,
      };
    }
    if (at.length > 1) {
      const names = at
        .map((id) => blocks.find((x) => x.block.id === id))
        .filter((b) => b !== undefined)
        .sort((a, b) => a.index - b.index)
        .map((b) => `Block ${b.index + 1}`);
      return { label: `Units in ${names.join(', ')}`, since: null };
    }
  }

  const c = r.latestCycle;
  if (c?.status === 'entry_working') return { label: 'Entering', since: c.entryTriggeredAt };
  if (c?.status === 'open')
    return { label: 'Holding', since: c.positionOpenedAt ?? c.entryTriggeredAt };
  if (c?.status === 'exit_working')
    return { label: 'Exiting', since: c.positionOpenedAt ?? c.entryTriggeredAt };
  return { label: 'Waiting for Entry', since: c?.closedAt ?? r.startedAt };
}
