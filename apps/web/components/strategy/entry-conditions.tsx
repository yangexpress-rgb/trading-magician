'use client';

import type { ProcessBlock } from '@tm/domain';
import { MiniInput } from './fields';

type Gate = ProcessBlock['ivGate'];

/** The gate with one bound changed; both empty is no gate (N716). */
export function withIvBound(
  gate: Gate,
  side: 'minPercentile' | 'maxPercentile',
  value: number | undefined,
): Gate {
  const lower = side === 'minPercentile' ? value : gate?.minPercentile;
  const upper = side === 'maxPercentile' ? value : gate?.maxPercentile;
  if (lower === undefined && upper === undefined) return undefined;
  return {
    ...(lower !== undefined ? { minPercentile: lower } : {}),
    ...(upper !== undefined ? { maxPercentile: upper } : {}),
  };
}

/** A typed bound: empty is no limit on that side; otherwise 0 to 100. */
export function parseIvBound(raw: string): number | undefined {
  if (raw.trim() === '') return undefined;
  const v = Number(raw);
  if (!Number.isFinite(v)) return undefined;
  return Math.max(0, Math.min(100, v));
}

/**
 * IV gate range brief v0.1 (N716, ADR 0199): a block's IV percentile range,
 * its Entry condition, inside the block card (Yong, 2026-12-13: the set-up is
 * by block, so it sits in each block, not in a strategy-level section). Both
 * bounds are optional and inclusive; neither set is no condition.
 */
export function IvRangeField({
  blockIndex,
  gate,
  onGate,
  issueAt,
}: {
  blockIndex: number;
  gate: Gate;
  onGate: (gate: Gate) => void;
  issueAt: (path: readonly (string | number)[]) => string | undefined;
}) {
  const at = (f: string) => issueAt(['process', 'blocks', blockIndex, 'ivGate', f]);
  const id = (f: string) => `block-${blockIndex + 1}-iv-${f}`;
  const error = issueAt(['process', 'blocks', blockIndex, 'ivGate']);
  return (
    <fieldset
      className="mt-2 text-sm"
      aria-label={`Block ${blockIndex + 1}: entry condition`}
      data-testid={`block-${blockIndex + 1}-entry-condition`}
    >
      <legend className="font-medium">Entry condition</legend>
      <div className="flex flex-wrap items-end gap-2">
        <span className="pb-1.5">Enter only when the IV percentile is between</span>
        <MiniInput
          id={id('min')}
          label="Lower bound"
          type="number"
          min={0}
          max={100}
          placeholder="no limit"
          className="w-28"
          value={gate?.minPercentile ?? ''}
          error={at('minPercentile')}
          onChange={(e) => onGate(withIvBound(gate, 'minPercentile', parseIvBound(e.target.value)))}
        />
        <span className="pb-1.5">and</span>
        <MiniInput
          id={id('max')}
          label="Upper bound"
          type="number"
          min={0}
          max={100}
          placeholder="no limit"
          className="w-28"
          value={gate?.maxPercentile ?? ''}
          error={at('maxPercentile')}
          onChange={(e) => onGate(withIvBound(gate, 'maxPercentile', parseIvBound(e.target.value)))}
        />
      </div>
      {error && <p className="text-xs text-danger">{error}</p>}
      <p className="mt-1 text-xs text-ink-muted">
        Leave a field empty for no limit on that side; a reading equal to a bound enters. Reads the
        underlying&rsquo;s stored IV percentile (1 year). Until 120 days of IV history exist, or
        with no reading in the last 5 trading days, it is unknown and the block sits the day out.
      </p>
    </fieldset>
  );
}
