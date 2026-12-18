'use client';

import { legIdMismatches, renewLegId, type StrategyDefinition } from '@tm/domain';
import { Alert } from '@tm/ui';

/**
 * Offers a new internal id for a leg whose id reads as another leg (N790,
 * spec Dec 18 P3-11), such as a "Buy call" leg still called `wheel-put` from
 * the Wheel it was made from. One press renames the leg and everything that
 * points at it; the change is saved with the next save, like any edit.
 */
export function LegIdNotice({
  definition,
  onChange,
  editable,
}: {
  definition: StrategyDefinition;
  onChange: (def: StrategyDefinition) => void;
  editable: boolean;
}) {
  const found = legIdMismatches(definition);
  if (found.length === 0) return null;
  return (
    <div className="mb-4" data-testid="leg-id-notice">
      <Alert tone="info">
        <ul className="space-y-1">
          {found.map((m) => (
            <li key={m.id} className="flex flex-wrap items-center gap-2">
              <span>
                The leg &ldquo;{m.label}&rdquo; keeps the internal id{' '}
                <span className="font-mono">{m.id}</span> from where it was copied, which reads as a{' '}
                {m.says} in logs and fills.
              </span>
              {editable ? (
                <button
                  type="button"
                  className="rounded-md border border-line bg-surface px-2 py-0.5 text-xs font-medium hover:bg-surface-2"
                  onClick={() => onChange(renewLegId(definition, m.id))}
                >
                  Give it a new id
                </button>
              ) : (
                <span className="text-xs text-ink-muted">
                  Stop the strategy to give it a new id.
                </span>
              )}
            </li>
          ))}
        </ul>
      </Alert>
    </div>
  );
}
