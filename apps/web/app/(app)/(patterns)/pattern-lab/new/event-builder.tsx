'use client';

import {
  CONTEXT_INSTRUMENT_ID,
  LAB_EVENT_INDEX,
  LAB_EVENT_LEVERAGED,
  LAB_EVENT_NAMED,
  LAB_SVXY_FROM,
  labDay,
  labEventInstrumentIds,
  labEventProblem,
  randomId,
  type ConditionGroup,
  type LabEventOn,
  type LabEventSide,
  type LabEventWatch,
} from '@tm/domain';
import { Alert, SelectField } from '@tm/ui';
import { useMemo, useState } from 'react';
import { ConditionTreeEditor } from '@/components/strategy/condition-editor';
import {
  EditorContext,
  type EditorContextValue,
  type InstrumentOption,
} from '@/components/strategy/editor-context';

/**
 * The event at the run's bar: every price an event reads is on the run's own bars, but the VIX,
 * which is read for its daily values only (N971).
 */
function retime<T>(node: T, interval: '1d' | '1h' | '5m' | '1m', vixId: string | undefined): T {
  if (Array.isArray(node)) return node.map((n) => retime(n, interval, vixId)) as T;
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) out[k] = retime(v, interval, vixId);
  if (typeof out.instrumentId === 'string' && typeof out.interval === 'string')
    out.interval = out.instrumentId === vixId ? '1d' : interval;
  return out as T;
}

/** "Lower three sessions in a row" on the instrument: the design's first event, as a start. */
function lowerThree(instrumentId: string): ConditionGroup {
  return {
    kind: 'group',
    id: randomId(),
    op: 'and',
    negate: false,
    children: [
      {
        kind: 'comparison',
        id: randomId(),
        left: {
          kind: 'indicator',
          id: randomId(),
          name: 'STREAK',
          params: { direction: 'down', minPct: 0 },
          field: 'close',
          offset: 0,
          instrumentId,
          interval: '1d',
          adjustment: 'split_and_dividend',
          session: 'regular',
        },
        operator: 'gte',
        right: { kind: 'constant', id: randomId(), value: '3' },
      },
    ],
  };
}

/**
 * The event of an "After an event I choose" run (design v3 §3, N968): built with the strategy
 * condition builder, then where it is looked for, what is watched after it, and when it counts.
 * The form refuses what Pattern Lab's bars can't answer, with the reason.
 */
export function EventBuilder({
  instruments,
  error,
  period = 'day',
}: {
  /** SPY, QQQ, the VIX, the six ETFs and the S&P 500's members, as the app registers them. */
  instruments: readonly InstrumentOption[];
  error?: string | undefined;
  /** The run's bar: daily, hourly (N971), or 5- and 1-minute bars (N976). */
  period?: 'day' | '1h' | '5m' | '1m';
}) {
  const bySymbol = useMemo(() => new Map(instruments.map((i) => [i.symbol, i])), [instruments]);
  const named = LAB_EVENT_NAMED.filter((s) => bySymbol.has(s));
  const members = instruments
    .filter((i) => !(LAB_EVENT_NAMED as readonly string[]).includes(i.symbol))
    .map((i) => i.symbol)
    .sort();
  const [where, setWhere] = useState<'each' | string>('QQQ');
  const [watch, setWatch] = useState<'same' | 'every' | string>('same');
  const [count, setCount] = useState<'first' | 'every'>('first');
  const [side, setSide] = useState<LabEventSide>('rise');
  const target = where === 'each' ? CONTEXT_INSTRUMENT_ID : (bySymbol.get(where)?.id ?? '');
  const interval = period === 'day' ? '1d' : period;
  const vixId = bySymbol.get(LAB_EVENT_INDEX)?.id;
  const [tree, setRoot] = useState<ConditionGroup>(() => lowerThree(target));
  const root = useMemo(() => retime(tree, interval, vixId), [tree, interval, vixId]);
  const [sessionOnly, setSessionOnly] = useState(false);

  const on: LabEventOn = where === 'each' ? { kind: 'each' } : { kind: 'named', symbol: where };
  const watched: LabEventWatch =
    watch === 'same' || watch === 'every' ? { kind: watch } : { kind: 'named', symbol: watch };
  const symbols: Record<string, string> = {};
  for (const id of labEventInstrumentIds(root)) {
    const s = instruments.find((i) => i.id === id)?.symbol;
    if (s) symbols[id] = s;
  }
  const problem = labEventProblem({ event: root, symbols, on, watch: watched }, period);
  const notes = [
    ...new Set([
      ...Object.values(symbols),
      ...(on.kind === 'named' ? [on.symbol] : []),
      ...(watched.kind === 'named' ? [watched.symbol] : []),
    ]),
  ].flatMap((s) => [
    ...(LAB_EVENT_LEVERAGED[s] ? [LAB_EVENT_LEVERAGED[s]] : []),
    ...(s === 'SVXY'
      ? [`SVXY is read from ${labDay(LAB_SVXY_FROM)}: its leverage changed in February 2018.`]
      : []),
  ]);

  const ctx: EditorContextValue = {
    instruments,
    defaultInstrumentId: target || undefined,
    accounts: [],
    timeZone: 'America/New_York',
    baseCurrency: 'USD',
    issueAt: () => undefined,
    editable: true,
    // "Each stock" is the stock being looked at, as "this instrument" is in a group strategy.
    slotMode: where === 'each' ? 'selection' : 'none',
    contextName: 'Each stock',
    universeClasses: ['stock'],
    labEvent: true,
  };
  const move = (next: string) => {
    // The starting event follows the instrument until it is changed.
    const to = next === 'each' ? CONTEXT_INSTRUMENT_ID : (bySymbol.get(next)?.id ?? '');
    const was = JSON.stringify(lowerThree(target).children[0]).replace(/"id":"[^"]+",?/g, '');
    const now = JSON.stringify(tree.children[0] ?? {}).replace(/"id":"[^"]+",?/g, '');
    if (tree.children.length === 1 && was === now) setRoot(lowerThree(to));
    setWhere(next);
    if (next === 'each') setWatch('same');
  };

  return (
    <div className="space-y-3" data-testid="lab-event-builder">
      <input
        type="hidden"
        name="eventSource"
        value={JSON.stringify({
          event: root,
          symbols,
          on,
          watch: watched,
          count,
          side,
          ...(period !== 'day' ? { sessionOnly } : {}),
        })}
      />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <SelectField
          label="Where it is looked for"
          name="eventOn"
          value={where}
          onChange={(e) => move(e.target.value)}
        >
          <option value="each">Each S&amp;P 500 stock, by itself</option>
          {/* The VIX is only watched (N985): an event is looked for on something it can count on. */}
          {named
            .filter((s) => s !== LAB_EVENT_INDEX)
            .map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          <optgroup label="An index member">
            {members.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </optgroup>
        </SelectField>
        <SelectField
          label="What is watched after it"
          name="eventWatch"
          value={watch}
          onChange={(e) => setWatch(e.target.value)}
          hint={
            watch === LAB_EVENT_INDEX
              ? 'The VIX can be watched for its path only, with no verdict: it can’t be bought.'
              : undefined
          }
        >
          <option value="same">{where === 'each' ? 'The same stock' : `${where} itself`}</option>
          {where !== 'each' && <option value="every">Every S&amp;P 500 stock</option>}
          {named
            .filter((s) => s !== where && where !== 'each')
            .map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
        </SelectField>
        <SelectField
          label="When it counts"
          name="eventCount"
          value={count}
          onChange={(e) => setCount(e.target.value as 'first' | 'every')}
          hint={
            where === 'each'
              ? 'For each stock, the first bar it becomes true.'
              : `The first bar it becomes true, and no new event until the last one’s window has passed.${period === '5m' || period === '1m' ? ' “Every bar” is refused on minute bars for an event true on more than 10% of bars.' : ''}`
          }
        >
          <option value="first">The first bar it becomes true</option>
          <option value="every">Every bar it is true</option>
        </SelectField>
        <SelectField
          label="Tested for"
          name="eventSide"
          value={side}
          onChange={(e) => setSide(e.target.value as LabEventSide)}
          hint={
            side === 'either'
              ? 'Holds up on whichever side passes both yardsticks; counts as 2 tries in the tally.'
              : side === 'fall'
                ? 'A fall: the figure must be below the shuffled copies’ 5th percentile and below zero, against both yardsticks.'
                : 'A rise: the figure must be above the shuffled copies’ 95th percentile and above zero, against both yardsticks.'
          }
        >
          <option value="rise">A rise</option>
          <option value="fall">A fall</option>
          <option value="either">Either (2 tries)</option>
        </SelectField>
      </div>
      {period !== 'day' && (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            name="eventSessionOnly"
            checked={sessionOnly}
            onChange={(e) => setSessionOnly(e.target.checked)}
          />
          Inside one session only: leave out windows that would cross a night
        </label>
      )}
      <EditorContext.Provider value={ctx}>
        <ConditionTreeEditor
          root={root}
          onChange={setRoot}
          label="The event"
          path={['source', 'event']}
        />
      </EditorContext.Provider>
      <p className="text-xs text-ink-muted">
        Worked out by the app’s own condition code on Pattern Lab’s{' '}
        {{ day: 'daily', '1h': 'hourly', '5m': '5-minute', '1m': '1-minute' }[period]} bars, from{' '}
        {labDay('2016-01-04')}: prices and volume, and the VIX on its daily values. A buy fills at
        the next bar’s open after the event bar. The run counts the events first and stops at once,
        with the count, when there are too few.
      </p>
      {period === '1m' && (
        <p className="text-xs text-ink-muted">
          On 1-minute bars a spike’s 60-bar limit is one hour. A member has minutes only in its
          years among the 100 most traded.
        </p>
      )}
      {notes.map((n) => (
        <p key={n} className="text-xs text-ink-muted">
          {n}
        </p>
      ))}
      {(problem ?? error) && <Alert tone="warn">{problem ?? error}</Alert>}
    </div>
  );
}
