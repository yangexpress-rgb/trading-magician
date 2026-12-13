'use client';

import { blockTitle, isAssetBlock, type BlockWithLeg, type ProcessBlock } from '@tm/domain';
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
 * IV gate range brief v0.1 §3.2 (N716, ADR 0199): an options process's Entry
 * conditions, shown before the blocks. Each options block has its own IV
 * percentile range (Yong's option A: the condition stays on the block), so a
 * Wheel can gate its puts and not its calls. A one-block process shows one
 * row. Both bounds are optional and inclusive; neither set is no condition.
 */
export function EntryConditionsSection({
  blocks,
  onGate,
  issueAt,
}: {
  blocks: readonly BlockWithLeg[];
  onGate: (blockId: string, gate: Gate) => void;
  issueAt: (path: readonly (string | number)[]) => string | undefined;
}) {
  const optionBlocks = blocks.filter((b) => !isAssetBlock(b) && b.leg?.option);
  return (
    <section aria-labelledby="entry-conditions-heading" data-testid="entry-conditions">
      <h3 id="entry-conditions-heading" className="text-base font-semibold">
        Entry conditions
      </h3>
      <p className="mb-2 text-xs text-ink-muted">
        Whether a block opens at all on a decision. Leave a field empty for no limit on that side; a
        reading equal to a bound enters. The reading is the underlying&rsquo;s stored IV percentile
        (1 year), the one stock strategies use as a condition. Until 120 days of IV history exist,
        or with no reading in the last 5 trading days, it is unknown and the block sits the day out.
      </p>
      {optionBlocks.length === 0 ? (
        <p className="text-sm text-ink-muted">No block trades options yet.</p>
      ) : (
        <ul className="space-y-2">
          {optionBlocks.map((b) => {
            const gate = b.block.ivGate;
            const at = (f: string) => issueAt(['process', 'blocks', b.index, 'ivGate', f]);
            const id = (f: string) => `block-${b.index + 1}-iv-${f}`;
            const error = issueAt(['process', 'blocks', b.index, 'ivGate']);
            return (
              <li key={b.block.id} className="text-sm">
                {optionBlocks.length > 1 && (
                  <p className="font-medium">
                    Block {b.index + 1}: {blockTitle(b)}
                  </p>
                )}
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
                    onChange={(e) =>
                      onGate(
                        b.block.id,
                        withIvBound(gate, 'minPercentile', parseIvBound(e.target.value)),
                      )
                    }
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
                    onChange={(e) =>
                      onGate(
                        b.block.id,
                        withIvBound(gate, 'maxPercentile', parseIvBound(e.target.value)),
                      )
                    }
                  />
                </div>
                {error && <p className="text-xs text-danger">{error}</p>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
