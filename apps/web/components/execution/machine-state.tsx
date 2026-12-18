'use client';

import { twoDecimalsPlain } from '@tm/domain';
import type { CloseProvenance, KeptCloseDecision } from '@tm/db';
import {
  formatDateTimeWithZone,
  machineSeries,
  type DisplayPreferences,
  type MachineDefinition,
} from '@tm/domain';
import { Card, cx } from '@tm/ui';
import { useMemo, useState } from 'react';
import { OrderDrawer } from '@/components/orders/order-drawer';
import { Truth } from '@/components/strategy/backtest-detail';
import {
  CheckLines,
  rowTitle,
  type RowReading,
  StateTotals,
  StartWhyLines,
  TransitionsTable,
  WhyLines,
} from '@/components/strategy/machine-report';
import type { MachineRunView } from '@/components/strategy/machine-view';
import { TransitionOrders } from './transition-orders';

interface Props {
  runs: readonly MachineRunView[];
  machine: MachineDefinition;
  /** Symbols by instrument id, for the targets and the Why readings. */
  symbols: readonly (readonly [string, string])[];
}

/** For the orders under a transition (N646): open one in the same Order details as Orders. */
interface OrderProps {
  prefs: DisplayPreferences;
}

/** The order a transition's list opened, in the Orders tab's own Order details. */
function useOrderDetails(prefs: DisplayPreferences, symbols: Props['symbols']) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const bySymbol = useMemo(() => new Map(symbols), [symbols]);
  return {
    open: setOpenId,
    drawer: (
      <OrderDrawer
        orderId={openId}
        version={version}
        prefs={prefs}
        symbols={bySymbol}
        onClose={() => setOpenId(null)}
        onChanged={() => setVersion((v) => v + 1)}
      />
    ),
  };
}

const changeText = (
  t: { kind: 'start' | 'switch'; fromStateId: string | null; toStateId: string },
  stateName: (id: string | null) => string,
) =>
  t.kind === 'start'
    ? `start in ${stateName(t.toStateId)}`
    : `${stateName(t.fromStateId)} → ${stateName(t.toStateId)}`;

/** Each run's kept close decisions, newest first (N619). */
export type CloseDecisions = Record<string, readonly KeptCloseDecision[]>;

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
      const parts = s.targets.map(
        (t) => `${bySymbol.get(t.instrumentId) ?? '?'} ${twoDecimalsPlain(Number(t.weightPct))}%`,
      );
      const cash = Math.max(0, 100 - held);
      if (cash > 0.0001) parts.push(`cash ${twoDecimalsPlain(cash)}%`);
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
export function MachineCurrentState({
  runs,
  machine,
  symbols,
  closes = {},
  prefs,
}: Props & OrderProps & { closes?: CloseDecisions }) {
  const { symbol, stateName, holds } = useNames(machine, symbols);
  const details = useOrderDetails(prefs, symbols);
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
            <div className="mt-3 rounded-md border border-line p-3">
              <h3 className="text-sm font-semibold">Why this state?</h3>
              <CloseReadings
                closes={closes[run.runtimeId] ?? []}
                machine={machine}
                symbol={symbol}
                stateName={stateName}
                prefs={prefs}
              />
              {last && (
                <div className="mt-3 border-t border-line pt-2">
                  <p className="text-sm">
                    Last transition, {last.decidedOn}: {changeText(last, stateName)}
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
                      <WhyLines
                        machine={machine}
                        rowId={last.rowId}
                        why={last.why}
                        symbol={symbol}
                      />
                    )}
                  </div>
                  <div className="mt-2">
                    <p className="text-xs text-ink-muted">Orders</p>
                    <TransitionOrders
                      transition={last}
                      label={`Orders of the last transition${several(runs, run.accountName)}`}
                      onOpen={details.open}
                    />
                  </div>
                </div>
              )}
            </div>
          </Card>
        );
      })}
      {details.drawer}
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
export function MachineTransitions({ runs, machine, symbols, prefs }: Props & OrderProps) {
  const { symbol, stateName } = useNames(machine, symbols);
  const details = useOrderDetails(prefs, symbols);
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
          rowAndState
          below={(row) => {
            const t = run.transitions.find((x) => x.seq === row.key);
            return t ? (
              <TransitionOrders
                transition={t}
                label={`Orders of ${row.on}: ${changeText(t, stateName)}`}
                onOpen={details.open}
              />
            ) : null;
          }}
        />
      ))}
      {details.drawer}
    </section>
  );
}

const STAY_REASON: Record<string, string> = {
  row: 'a stay row was the first true row',
  same_state: 'the first true row names the state already held',
  unknown: 'a row could not be read, so nothing below it may decide',
  no_row: 'no row was true',
};

/**
 * What the worker found at each close (N619): pick a close, then every row it
 * tested from the top, true or false, with each condition in words and the
 * values it compared, up to the row that decided.
 */
function CloseReadings({
  closes,
  machine,
  symbol,
  stateName,
  prefs,
}: {
  closes: readonly KeptCloseDecision[];
  machine: MachineDefinition;
  symbol: (id: string) => string | undefined;
  stateName: (id: string | null) => string;
  prefs: DisplayPreferences;
}) {
  const [on, setOn] = useState(closes[0]?.on ?? '');
  const d = closes.find((c) => c.on === on) ?? closes[0];
  if (!d)
    return (
      <p className="mt-1 text-sm text-ink-muted">
        No close has been decided since each close&apos;s readings started being kept (Dec 5, 2026).
        The next close decided adds the first.
      </p>
    );
  const rows = new Map(machine.machine.rows.map((r) => [r.id, r]));
  // Rows tested in order; rows kept only because a rule refers to them (N654) are not listed.
  const tested = d.rows.filter((r) => !r.ref);
  const refs = new Map(
    d.rows.map((r) => [r.rowId, { truth: r.truth, why: r.why as RowReading['why'] }]),
  );
  const outcome = (rowId: string) => {
    const o = rows.get(rowId)?.outcome;
    if (!o) return '';
    return o.kind === 'stay' ? 'stay' : `go to ${stateName(o.stateId)}`;
  };
  return (
    <div className="mt-1 space-y-2 text-sm">
      <label className="flex flex-wrap items-center gap-2">
        <span className="text-ink-muted">Close</span>
        <select
          className="rounded border border-line bg-surface px-2 py-1"
          value={d.on}
          onChange={(e) => setOn(e.target.value)}
        >
          {closes.map((c) => (
            <option key={c.on} value={c.on}>
              {c.on}
              {c.kind === 'switch'
                ? ` · ${stateName(c.fromStateId)} → ${stateName(c.stateId)}`
                : ` · ${stateName(c.stateId)}`}
            </option>
          ))}
        </select>
      </label>
      <p>
        At the {d.on} close:{' '}
        {d.kind === 'switch' ? (
          <span className="font-semibold">
            {stateName(d.fromStateId)} → {stateName(d.stateId)}
          </span>
        ) : (
          <>
            stayed in <span className="font-semibold">{stateName(d.stateId)}</span>
          </>
        )}
        {d.rowId ? `, decided by ${rowTitle(machine, d.rowId)}` : ''}
        {d.kind === 'stay' && d.reason ? ` (${STAY_REASON[d.reason] ?? d.reason})` : ''}.
        <span className="text-ink-muted">
          {' '}
          Rows are tested from the top; the first true row decides. Open a row for its conditions
          and values.
        </span>
      </p>
      <CloseSource decision={d} machine={machine} symbol={symbol} prefs={prefs} />
      <details>
        <summary className="cursor-pointer text-sm">
          Row by row: the {tested.length} rows tested
        </summary>
        <div className="mt-2">
          <ol className="space-y-2" aria-label={`Rows tested at the ${d.on} close`}>
            {tested.map((r) => {
              const deciding = r.rowId === d.rowId;
              return (
                <li
                  key={r.rowId}
                  className={cx(
                    'rounded border p-2',
                    deciding ? 'border-accent bg-accent/5' : 'border-line',
                  )}
                >
                  <details>
                    <summary className="flex cursor-pointer flex-wrap items-baseline gap-2">
                      <Truth value={r.truth} />
                      <span className="font-medium first-letter:uppercase">
                        {rowTitle(machine, r.rowId)}
                      </span>
                      <span className="text-ink-muted">→ {outcome(r.rowId)}</span>
                      {deciding && (
                        <span className="text-xs font-semibold text-accent">Decided</span>
                      )}
                      <span className="text-xs text-ink-muted">Show conditions</span>
                    </summary>
                    {r.why.length > 0 ? (
                      <div className="mt-1 pl-1">
                        <CheckLines
                          machine={machine}
                          rowId={r.rowId}
                          why={r.why as Parameters<typeof CheckLines>[0]['why']}
                          symbol={symbol}
                          refs={refs}
                        />
                      </div>
                    ) : (
                      <p className="mt-1 text-xs text-ink-muted">No condition: always true.</p>
                    )}
                  </details>
                </li>
              );
            })}
          </ol>
        </div>
      </details>
    </div>
  );
}

const INTERVAL_WORDS: Record<string, string> = {
  '1m': '1-minute',
  '5m': '5-minute',
  '15m': '15-minute',
  '30m': '30-minute',
  '1h': 'hourly',
  '4h': '4-hour',
  '1d': 'daily',
  '1w': 'weekly',
};
const ADJUSTMENT_WORDS: Record<string, string> = {
  split_and_dividend: 'split- and dividend-adjusted',
  split_only: 'split-adjusted',
  none: 'unadjusted',
};
const SESSION_WORDS: Record<string, string> = {
  regular: 'regular session',
  extended: 'extended hours',
};

/** "daily bars, split- and dividend-adjusted, regular session". */
const basisText = (s: { interval: string; adjustment: string; session: string }) =>
  `${INTERVAL_WORDS[s.interval] ?? s.interval} bars, ${ADJUSTMENT_WORDS[s.adjustment] ?? s.adjustment}, ${SESSION_WORDS[s.session] ?? s.session}`;

/** "Alpaca (SIP feed)": the feed's name, and the provider's own feed where it has one. */
const feedText = (f: CloseProvenance['series'][number]['feed']) =>
  f ? `${f.name}${f.dataFeed ? ` (${f.dataFeed.toUpperCase()} feed)` : ''}` : 'a feed not named';

/**
 * Where a close reading's values came from (N652): the feed and bars the
 * worker read, kept with the reading at decision time. A reading kept before
 * then says so, with the bars its rows read and when it was kept.
 */
export function CloseSource({
  decision,
  machine,
  symbol,
  prefs,
}: {
  decision: KeptCloseDecision;
  machine: MachineDefinition;
  symbol: (id: string) => string | undefined;
  prefs: DisplayPreferences;
}) {
  const p = decision.provenance;
  const when = (iso: string) => formatDateTimeWithZone(iso, prefs);
  if (!p) {
    const read = new Map<string, string>();
    for (const e of machineSeries(machine))
      read.set(
        `${e.instrumentId}|${e.interval}|${e.adjustment}|${e.session}`,
        `${symbol(e.instrumentId) ?? '?'} ${basisText(e)}`,
      );
    return (
      <p className="text-xs text-ink-muted" aria-label="Source of this reading">
        <span className="font-medium text-ink">Source:</span> not recorded with this reading
        (readings kept before Dec 8, 2026 did not store their feed). Decided and kept{' '}
        {when(decision.keptAt)}. The rows read {[...read.values()].join('; ')}.
      </p>
    );
  }
  // One clause per feed and bar basis, naming the symbols and the last bar read.
  const groups = new Map<string, { head: string; parts: string[] }>();
  for (const s of p.series) {
    const key = `${feedText(s.feed)}|${basisText(s)}`;
    const g = groups.get(key) ?? { head: `${feedText(s.feed)}, ${basisText(s)}`, parts: [] };
    g.parts.push(
      s.bar ? `${s.symbol} bar ending ${when(s.bar.end)}` : `${s.symbol}: no bar at this close`,
    );
    groups.set(key, g);
  }
  return (
    <p className="text-xs text-ink-muted" aria-label="Source of this reading">
      <span className="font-medium text-ink">Source:</span>{' '}
      {[...groups.values()].map((g) => `${g.head}: ${g.parts.join(', ')}`).join('; ')}. Decided{' '}
      {when(p.decidedAt)}; values are as stored then.
    </p>
  );
}
