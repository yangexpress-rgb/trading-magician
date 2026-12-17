'use client';

import type { OrderDetailDto } from '@tm/contracts';
import {
  leafCalculation,
  neededText,
  readingText,
  verdictText,
  type ExplainLeaf,
  type TriggerExplain,
} from '@tm/domain/trigger-explain';
import { Badge } from '@tm/ui';

type TriggerEvent = NonNullable<OrderDetailDto['triggerEvent']>;

function status(
  leaf: ExplainLeaf,
  x: TriggerExplain,
): { label: string; tone: 'ok' | 'neutral' | 'warn' } {
  if (leaf.met === true) return { label: x.truth === true ? 'Fired' : 'Met', tone: 'ok' };
  if (leaf.met === false) return { label: 'Not met', tone: 'neutral' };
  return { label: 'Unknown', tone: 'warn' };
}

/**
 * N742: the order's reason. The verdict names the condition(s) that decided
 * it, then one row per condition: the measure, its reading, what it needed,
 * and whether it held, with the calculation behind position measures. Raw
 * expression ids and values stay in the collapsed advanced layer.
 */
export function TriggerReason({
  event,
  phase,
  when,
}: {
  event: TriggerEvent;
  phase: 'entry' | 'exit';
  when: (iso: string | null) => string;
}) {
  const x = event.explain;
  const raw = Object.entries(event.values ?? {});
  return (
    <div className="space-y-3">
      {x ? (
        <>
          <p className="font-medium text-content">{verdictText(x, phase)}</p>
          <ul className="space-y-2" aria-label="Conditions">
            {x.leaves.map((leaf) => {
              const s = status(leaf, x);
              const calc = leafCalculation(leaf, x.anchors);
              return (
                <li key={leaf.id} className="rounded-md border border-line p-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="text-content">{leaf.measure}</span>
                    <Badge tone={s.tone}>{s.label}</Badge>
                  </div>
                  <p className="text-xs text-ink-muted">
                    Reading <span className="text-content">{readingText(leaf.reading)}</span> ·
                    needed <span className="text-content">{neededText(leaf)}</span>
                  </p>
                  {calc && <p className="text-xs text-ink-muted">{calc}</p>}
                </li>
              );
            })}
            {x.leaves.length === 0 && (
              <li className="text-ink-muted">No conditions: the timing alone placed it.</li>
            )}
          </ul>
        </>
      ) : (
        <p className="text-content">
          Result: {event.result === 'true' ? 'true' : event.result} (this check kept no labelled
          readings)
        </p>
      )}
      <p className="text-xs text-ink-muted">
        Evaluated {when(event.evaluatedAt)} · data as of {when(event.dataTime)}
        {x && !event.explainStored
          ? " · labelled from the stored readings and the order's strategy version"
          : ''}
      </p>
      {raw.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-ink-muted">Advanced: raw readings</summary>
          <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt className="text-ink-muted">Event</dt>
            <dd className="font-mono [overflow-wrap:anywhere]">{event.id}</dd>
            {raw.map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="font-mono text-ink-muted [overflow-wrap:anywhere]">{k}</dt>
                <dd className="font-mono [overflow-wrap:anywhere]">
                  {typeof v === 'string' || typeof v === 'number' ? String(v) : JSON.stringify(v)}
                </dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </div>
  );
}
