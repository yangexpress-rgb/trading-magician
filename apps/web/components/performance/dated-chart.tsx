'use client';

import type { ReactNode } from 'react';
import { useId } from 'react';
import { chartScale, dateTicks, pathOf } from '@/lib/performance-chart';

const W = 600;
const H = 180;

/**
 * A Performance chart by session date (N521): the line, an optional dashed
 * reference line (where the money started), dated ticks below with the month
 * and year written only where they change, and the end figure in the corner.
 */
export function DatedChart({
  title,
  dates,
  values,
  reference,
  referenceLabel,
  format,
  figure,
  summary,
}: {
  title: string;
  dates: readonly string[];
  values: readonly number[];
  /** One value per session, drawn dashed; omitted for none. */
  reference?: readonly number[] | undefined;
  referenceLabel?: string | undefined;
  format: (v: number) => string;
  /** The end figure (dollars and percent) shown beside the title. */
  figure: ReactNode;
  summary: string;
}) {
  const id = useId();
  const scale = chartScale(values, reference ?? [], W, H);
  const ticks = dateTicks(dates, 7);
  const last = values.length - 1;
  return (
    <figure aria-labelledby={id} className="rounded-md border border-line p-3">
      <figcaption className="mb-1 flex flex-wrap items-baseline justify-between gap-x-3">
        <span id={id} className="text-sm font-medium">
          {title}
        </span>
        <span className="text-sm tabular-nums">{figure}</span>
      </figcaption>
      {reference && referenceLabel && (
        <p className="mb-1 flex items-center gap-1.5 text-xs text-ink-muted">
          <svg width="18" height="4" aria-hidden="true" className="text-ink-muted">
            <line x1="0" y1="2" x2="18" y2="2" stroke="currentColor" strokeDasharray="4 3" />
          </svg>
          {referenceLabel}
        </p>
      )}
      <div className="flex gap-2">
        <div className="flex flex-col justify-between text-right text-xs text-ink-muted tabular-nums">
          <span>{format(scale.hi)}</span>
          <span>{format(scale.lo)}</span>
        </div>
        <div className="min-w-0 flex-1">
          <div className="relative">
            <svg
              role="img"
              aria-label={summary}
              viewBox={`0 0 ${W} ${H}`}
              preserveAspectRatio="none"
              className="block h-44 w-full text-accent"
            >
              {ticks.map((t) => (
                <line
                  key={t.index}
                  x1={scale.x(t.index)}
                  x2={scale.x(t.index)}
                  y1={0}
                  y2={H}
                  className="text-line"
                  stroke="currentColor"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {reference && reference.length > 0 && (
                <path
                  d={pathOf(reference, scale)}
                  fill="none"
                  className="text-ink-muted"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeDasharray="6 4"
                  vectorEffect="non-scaling-stroke"
                />
              )}
              <path
                d={pathOf(values, scale)}
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            {last >= 0 && (
              <span
                aria-hidden="true"
                className="absolute h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent"
                style={{
                  left: `${(scale.x(last) / W) * 100}%`,
                  top: `${(scale.y(values[last] ?? 0) / H) * 100}%`,
                }}
              />
            )}
          </div>
          <div aria-hidden="true" className="relative mt-1 h-4 text-xs text-ink-muted">
            {ticks.map((t, i) => (
              <span
                key={t.index}
                className="absolute whitespace-nowrap tabular-nums"
                style={{
                  left: `${t.at * 100}%`,
                  transform:
                    i === 0
                      ? 'none'
                      : i === ticks.length - 1
                        ? 'translateX(-100%)'
                        : 'translateX(-50%)',
                }}
              >
                {t.label}
              </span>
            ))}
          </div>
        </div>
      </div>
    </figure>
  );
}
