'use client';

import type { MachineDefinition } from '@tm/domain';
import { Card } from '@tm/ui';
import {
  StateTotals,
  StartWhyLines,
  TransitionsTable,
  WhyLines,
} from '@/components/strategy/machine-report';
import type { MachineRunView } from '@/components/strategy/machine-view';

interface Props {
  runs: readonly MachineRunView[];
  machine: MachineDefinition;
  /** Symbols by instrument id, for the targets and the Why readings. */
  symbols: readonly (readonly [string, string])[];
}

function useNames(machine: MachineDefinition, symbols: Props['symbols']) {
  const bySymbol = new Map(symbols);
  const states = new Map(machine.machine.states.map((s) => [s.id, s]));
  return {
    symbol: (id: string) => bySymbol.get(id),
    stateName: (id: string | null) => (id ? (states.get(id)?.name ?? '?') : ''),
    /** What a state holds: its target weights, the rest in cash. */
    holds: (id: string | null) => {
      const s = id ? states.get(id) : undefined;
      if (!s) return null;
      if (s.targets.length === 0) return 'Nothing: all cash';
      const held = s.targets.reduce((n, t) => n + Number(t.weightPct || 0), 0);
      const parts = s.targets.map((t) => `${bySymbol.get(t.instrumentId) ?? '?'} ${t.weightPct}%`);
      const cash = Math.max(0, 100 - held);
      if (cash > 0.0001) parts.push(`cash ${Number(cash.toFixed(4))}%`);
      return parts.join(', ');
    },
  };
}

const several = (runs: Props['runs'], name: string) => (runs.length > 1 ? ` on ${name}` : '');

/**
 * A state machine's current state on its execution page (N616): the state the
 * active row chose, since when, its day count, the last close decided, what
 * the state holds, and the last transition with the row's readings. The same
 * data and words as Strategy Lab's "State on <account>" card.
 */
export function MachineCurrentState({ runs, machine, symbols }: Props) {
  const { symbol, stateName, holds } = useNames(machine, symbols);
  return (
    <section aria-labelledby="current-state-heading" className="mb-6 space-y-3">
      <h2 id="current-state-heading" className="section-title">
        Current state
      </h2>
      {runs.map((run) => {
        const last = run.transitions.at(-1);
        const holding = holds(run.currentStateId);
        return (
          <Card key={run.runtimeId} aria-label={`State on ${run.accountName}`}>
            <p className="text-sm text-ink-muted">State on {run.accountName}</p>
            {!run.proposal && !run.confirmed ? (
              <p className="mt-1 text-sm text-ink-muted">
                Replaying the rows over the history. This takes a minute after Start.
              </p>
            ) : (
              <p className="mt-1 text-sm">
                <span className="text-lg font-semibold">{stateName(run.currentStateId)}</span>
                {run.since && ` since ${run.since}`}
                {run.confirmed && run.daysInState !== null && (
                  <span> · day {run.daysInState} in it</span>
                )}
                {run.lastDecidedOn && (
                  <span className="text-ink-muted"> · last close decided {run.lastDecidedOn}</span>
                )}
              </p>
            )}
            {!run.confirmed && run.proposal && (
              <p className="mt-1 text-sm text-warn">
                Awaiting your Confirm Start in Strategy Lab: no orders placed yet.
              </p>
            )}
            {holding && (
              <p className="mt-1 text-sm">
                <span className="text-ink-muted">Holds: </span>
                <span className="text-content">{holding}</span>
              </p>
            )}
            {run.confirmed && run.daysInState !== null && (
              <p className="mt-1 text-xs text-ink-muted">
                The day count runs from when this state was chosen, the replay before Start
                included. Time in each state since Start counts only days since Start.
              </p>
            )}
            {last && (
              <div className="mt-3 rounded-md border border-line p-3">
                <h3 className="text-sm font-semibold">Why this state?</h3>
                <p className="mt-1 text-sm">
                  Last transition, {last.decidedOn}:{' '}
                  {last.kind === 'start'
                    ? `start in ${stateName(last.toStateId)}`
                    : `${stateName(last.fromStateId)} → ${stateName(last.toStateId)}`}
                </p>
                <div className="mt-1">
                  {last.kind === 'start' ? (
                    <StartWhyLines
                      machine={machine}
                      toStateId={last.toStateId}
                      entered={last.entered}
                      symbol={symbol}
                    />
                  ) : (
                    <WhyLines machine={machine} rowId={last.rowId} why={last.why} symbol={symbol} />
                  )}
                </div>
              </div>
            )}
          </Card>
        );
      })}
    </section>
  );
}

/** Time in each state since Start (N616): in place of cycle results for a state machine. */
export function MachineStateTimes({ runs, machine, symbols }: Props) {
  const { stateName } = useNames(machine, symbols);
  return (
    <section aria-labelledby="state-times-heading" className="mb-6 space-y-3">
      <h2 id="state-times-heading" className="section-title">
        Time in each state since Start
      </h2>
      <p className="text-xs text-ink-muted">
        A state machine is measured by its stays, from Start: days and P/L in each state. Cycle
        counts and win rate do not apply.
      </p>
      {runs.map((run) => (
        <div key={run.runtimeId}>
          {runs.length > 1 && <h3 className="mb-1 text-sm font-semibold">{run.accountName}</h3>}
          <StateTotals stays={run.stays} name={stateName} />
        </div>
      ))}
    </section>
  );
}

/** Every transition of each run (N616), as Strategy Lab lists them. */
export function MachineTransitions({ runs, machine, symbols }: Props) {
  const { symbol, stateName } = useNames(machine, symbols);
  const shown = runs.filter((r) => r.transitions.length > 0);
  if (shown.length === 0) return null;
  return (
    <section aria-labelledby="transitions-heading" className="mb-6 space-y-3">
      <h2 id="transitions-heading" className="section-title">
        Transitions
      </h2>
      {shown.map((run) => (
        <TransitionsTable
          key={run.runtimeId}
          label={`Run transitions${several(runs, run.accountName)}`}
          transitions={run.transitions.map((t) => ({
            key: t.seq,
            kind: t.kind,
            on: t.decidedOn,
            fromStateId: t.fromStateId,
            toStateId: t.toStateId,
            rowId: t.rowId,
            why: t.why,
            entered: t.entered,
            outcome: t.outcome,
            attempts: t.rounds,
            completedOn: t.completedOn,
          }))}
          name={stateName}
          machine={machine}
          symbol={symbol}
        />
      ))}
    </section>
  );
}
