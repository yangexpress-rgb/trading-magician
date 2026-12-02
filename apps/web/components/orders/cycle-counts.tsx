'use client';

import type { RunDetailKindDto, RuntimeSummaryDto } from '@tm/contracts';
import { cx } from '@tm/ui';

/**
 * This run's cycles by outcome (N280): each count is a larger figure in its own colour
 * (completed green, active blue, rejected red, entering amber; a zero stays grey) above a
 * small label (N281). With `onOpen` (phones, mobile cockpit §2.4) each figure is its own
 * tap target that opens the orders behind it.
 */
export function CycleCounts({
  cycles,
  onOpen,
}: {
  cycles: RuntimeSummaryDto['cycles'];
  onOpen?: (kind: RunDetailKindDto, column: string) => void;
}) {
  const parts: { n: number; label: string; hint: string; tone: string; kind: RunDetailKindDto }[] =
    [
      {
        n: cycles.completed,
        label: 'completed',
        hint: 'Entry filled and Exit closed the position',
        tone: 'text-ok',
        kind: 'completed',
      },
      {
        n: cycles.active,
        label: 'active',
        hint: 'Entry filled; the position is open or exiting',
        tone: 'text-info',
        kind: 'active',
      },
      {
        n: cycles.rejected,
        label: 'rejected',
        hint: 'Never started: nothing filled (refused by a risk limit, rejected, canceled or expired)',
        tone: 'text-danger',
        kind: 'rejected',
      },
    ];
  if (cycles.entering > 0)
    parts.push({
      n: cycles.entering,
      label: 'entering',
      hint: 'Entry orders still working',
      tone: 'text-warn',
      kind: 'entering',
    });
  return (
    <div className="mt-2">
      <p className="text-xs font-semibold text-ink-muted">Cycles</p>
      <dl className="mt-0.5 flex flex-wrap gap-x-5 gap-y-1" aria-label="Cycles this run">
        {parts.map((p) => {
          return onOpen ? (
            <div key={p.label}>
              <dt className="sr-only">{p.label}</dt>
              <dd>
                <button
                  type="button"
                  className="flex min-h-11 min-w-11 flex-col items-start justify-center rounded-md px-1 text-left hover:bg-surface-2"
                  aria-label={`${p.n} ${p.label}: show these orders`}
                  onClick={() => onOpen(p.kind, p.label.charAt(0).toUpperCase() + p.label.slice(1))}
                >
                  <span
                    className={cx(
                      'text-xl font-bold leading-tight tabular-nums',
                      p.n > 0 ? p.tone : 'text-ink-muted',
                    )}
                  >
                    {p.n}
                  </span>
                  <span className="text-xs text-ink-muted">{p.label}</span>
                </button>
              </dd>
            </div>
          ) : (
            <div key={p.label} title={p.hint} className="flex flex-col">
              <dt className="order-2 text-xs text-ink-muted">{p.label}</dt>
              <dd
                className={cx(
                  'order-1 text-xl font-bold leading-tight tabular-nums',
                  p.n > 0 ? p.tone : 'text-ink-muted',
                )}
              >
                {p.n}
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}
