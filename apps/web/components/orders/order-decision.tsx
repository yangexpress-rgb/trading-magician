'use client';

import type { OrderDecisionDto } from '@tm/contracts';
import { formatDay } from '@/lib/backtest-text';
import {
  CheckLines,
  enteredText,
  rowTitle,
  OUTCOME_TEXT,
} from '@/components/strategy/machine-report';

/**
 * The decision behind a state-machine order (N523, ADR 0147): the stored
 * transition its cycle belongs to, in the order's own version's words. Read
 * as stored; nothing is recomputed. Shown in the Details dialog in place of a
 * leg's conditions and trigger, which these orders don't have.
 */
export function decisionRows(
  decision: OrderDecisionDto,
  legLabel: string,
  attempt: number,
): [string, React.ReactNode][] {
  const { machine, transition: t } = decision;
  const name = (id: string | null) =>
    (id && machine.machine.states.find((s) => s.id === id)?.name) || id || '?';
  if (!t)
    return [
      ['Leg', legLabel],
      ['Decision', 'Not recorded: no transition carries this order.'],
    ];
  const start = t.kind === 'start';
  const rows: [string, React.ReactNode][] = [
    ['Leg', legLabel],
    [
      'Decided',
      `At the ${formatDay(t.decidedOn)} close${start ? ', when Start was confirmed' : ''}`,
    ],
    [
      'State',
      start ? `Start in ${name(t.toStateId)}` : `${name(t.fromStateId)} → ${name(t.toStateId)}`,
    ],
    [
      'Rule',
      start
        ? enteredText(t.entered, name(t.toStateId), machine, name)
        : capitalise(rowTitle(machine, t.rowId)),
    ],
    [
      'Round',
      `${attempt} of ${Math.max(t.rounds, attempt)}${attempt > 1 ? ': the earlier round did not finish the rebalance' : ''}`,
    ],
    [
      'Outcome',
      `${OUTCOME_TEXT[t.outcome] ?? t.outcome}${t.completedOn ? ` (${formatDay(t.completedOn)})` : ''}`,
    ],
  ];
  return rows;
}

function capitalise(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The deciding row's checks at that close, as the strategy page lists them. */
export function DecisionValues({
  decision,
  symbol,
}: {
  decision: OrderDecisionDto;
  symbol: (id: string) => string | undefined;
}) {
  const t = decision.transition;
  if (!t) return null;
  const rowId = t.kind === 'start' ? (t.entered?.rowId ?? null) : t.rowId;
  const why = t.kind === 'start' ? (t.entered?.why ?? []) : t.why;
  if (!rowId) return null;
  if (why.length === 0)
    return <p className="mt-2 text-ink-muted">Values read: none, the row is always true.</p>;
  return (
    <div className="mt-2">
      <p className="text-ink-muted">Values read at that close</p>
      <div className="mt-1">
        <CheckLines machine={decision.machine} rowId={rowId} why={why} symbol={symbol} />
      </div>
    </div>
  );
}
