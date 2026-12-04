import type { ProcessRunView } from '@tm/db';
import {
  blockActionWords,
  blockTitle,
  causeWords,
  formatDateTime,
  isAssetBlock,
  isLegSet,
  ivGateWords,
  nowOnWords,
  outcomesOf,
  outcomeWordsOf,
  processBlocks,
  processExitWords,
  targetWords,
  trackWaitWords,
  type DisplayPreferences,
  type ProcessOutcome,
  type ProcessTrack,
  type StrategyDefinition,
} from '@tm/domain';
import { Badge, Card, Table, Td, Th } from '@tm/ui';
import { AccountLabel } from '@/components/accounts/account-label';

export interface ProcessSectionRun {
  runtimeId: string;
  accountName: string;
  accountMode: 'paper' | 'live';
  /** The definition of the version the run is pinned to. */
  definition: StrategyDefinition;
  process: ProcessRunView;
}

/** A NYSE day (YYYY-MM-DD) as the user's locale writes it. */
const dayWords = (day: string, prefs: DisplayPreferences) =>
  formatDateTime(`${day}T12:00:00Z`, { ...prefs, timeZone: 'UTC' }, { dateStyle: 'medium' });

/**
 * An options process's run view (process brief v0.1 §6, ADR 0127 P3, N429):
 * where each unit is now ("Now on: Block 2 — Sell call") and the outcome that
 * brought it there, the blocks in order with their transitions in words, and
 * every move the run has made.
 */
export function ProcessSection({
  runs,
  prefs,
}: {
  runs: readonly ProcessSectionRun[];
  prefs: DisplayPreferences;
}) {
  if (runs.length === 0) return null;
  return (
    <section aria-labelledby="process-heading" className="mb-6 space-y-3">
      <h2 id="process-heading" className="section-title">
        Process
      </h2>
      {runs.map((r) => (
        <ProcessRunCard key={r.runtimeId} run={r} prefs={prefs} several={runs.length > 1} />
      ))}
    </section>
  );
}

function ProcessRunCard({
  run,
  prefs,
  several,
}: {
  run: ProcessSectionRun;
  prefs: DisplayPreferences;
  several: boolean;
}) {
  const def = run.definition;
  const { tracks, moves, endedReason } = run.process;
  const units = def.process?.units ?? 1;
  const blocks = processBlocks(def);
  const unitsAt = (blockId: string) =>
    tracks.filter((t) => !t.ended && t.blockId === blockId).map((t) => t.unit);
  return (
    <Card className="space-y-4">
      {several && <AccountLabel name={run.accountName} mode={run.accountMode} />}
      <NowOn def={def} tracks={tracks} units={units} prefs={prefs} endedReason={endedReason} />
      <div>
        <h3 className="text-sm font-semibold">Blocks</h3>
        <ol aria-label="Blocks" className="mt-2 space-y-2">
          {blocks.map((b) => {
            const here = unitsAt(b.block.id);
            const set = isLegSet(b);
            return (
              <li
                key={b.block.id}
                aria-current={here.length > 0 ? 'step' : undefined}
                className={`rounded-md border p-3 text-sm ${
                  here.length > 0 ? 'border-accent bg-accent/5' : 'border-line'
                }`}
              >
                <p className="font-medium">
                  Block {b.index + 1} — {blockTitle(b)}
                  {b.block.name?.trim() && (
                    <span className="ml-2 font-normal text-ink-muted">{blockActionWords(b)}</span>
                  )}
                  {here.length > 0 && (
                    <Badge tone="info" icon={false} className="ml-2">
                      {units > 1
                        ? `Now on: ${here.length === 1 ? 'unit' : 'units'} ${here.join(', ')}`
                        : 'Now on'}
                    </Badge>
                  )}
                </p>
                {(set ||
                  isAssetBlock(b) ||
                  b.block.costFloor ||
                  b.block.ivGate ||
                  (b.block.exits ?? []).length > 0) && (
                  <ul className="mt-1 list-disc pl-5 text-ink-muted">
                    {set && <li>{b.legs.length} legs, opened and closed together on one expiry</li>}
                    {isAssetBlock(b) && (
                      <li>
                        {blockActionWords(b) === 'Sell shares'
                          ? 'Sells every lot the unit holds, at market'
                          : 'Buys one 100-share lot for the unit, at market'}
                      </li>
                    )}
                    {b.block.ivGate && <li>{ivGateWords(b.block.ivGate)}</li>}
                    {b.block.costFloor && (
                      <li>Never sells a call below the shares&rsquo; average cost</li>
                    )}
                    {(b.block.exits ?? []).map((e) => (
                      <li key={e.id}>{processExitWords(e, set)}</li>
                    ))}
                  </ul>
                )}
                <ul aria-label={`Block ${b.index + 1} transitions`} className="mt-1 space-y-0.5">
                  {outcomesOf(b).map((o) => (
                    <li key={o}>
                      {outcomeWordsOf(b, o)}, {targetWords(def, b.block.on[o as ProcessOutcome])}.
                    </li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ol>
      </div>
      <div>
        <h3 className="text-sm font-semibold">Moves</h3>
        {moves.length === 0 ? (
          <p className="mt-1 text-sm text-ink-muted">
            No moves yet: every unit is still on the block it started at.
          </p>
        ) : (
          <Table label="Process moves">
            <thead>
              <tr>
                <Th>Day</Th>
                {units > 1 && <Th numeric>Unit</Th>}
                <Th>What happened</Th>
              </tr>
            </thead>
            <tbody>
              {[...moves].reverse().map((m) => (
                <tr key={m.seq}>
                  <Td sortValue={m.decidedOn} className="whitespace-nowrap">
                    {dayWords(m.decidedOn, prefs)}
                  </Td>
                  {units > 1 && <Td numeric>{m.unit ?? '—'}</Td>}
                  <Td>{m.words}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </div>
    </Card>
  );
}

/** "Now on: Block 2 — Sell call", per unit when U > 1 (C1-A). */
function NowOn({
  def,
  tracks,
  units,
  prefs,
  endedReason,
}: {
  def: StrategyDefinition;
  tracks: readonly ProcessTrack[];
  units: number;
  prefs: DisplayPreferences;
  endedReason: string | null;
}) {
  if (tracks.length === 0)
    return (
      <p className="text-sm">
        <span className="font-semibold">Now on:</span>{' '}
        {nowOnWords(def, def.process?.blocks[0]?.id ?? '')}
        <span className="text-ink-muted">, from the run&rsquo;s first decision.</span>
      </p>
    );
  const detail = (t: ProcessTrack) => {
    const since = formatDateTime(t.since, prefs, { dateStyle: 'medium' });
    const why = t.cause
      ? `since ${since}, after ${causeWords(def, t.cause)}`
      : `since ${since}, the start`;
    const wait = trackWaitWords(def, t);
    const lots =
      units > 1 && (t.lots ?? 0) > 0
        ? `holds ${t.lots} ${t.lots === 1 ? 'lot' : 'lots'} of 100 shares`
        : undefined;
    return [why, lots, wait].filter(Boolean).join('; ');
  };
  return (
    <div className="text-sm">
      {endedReason && (
        <p className="mb-1">
          <span className="font-semibold">The process ended:</span> {endedReason}
        </p>
      )}
      {units === 1 && tracks[0] ? (
        <p>
          <span className="font-semibold">
            {tracks[0].ended ? 'Ended at' : 'Now on'}: {nowOnWords(def, tracks[0].blockId)}
          </span>
          <span className="block text-ink-muted">
            {detail(tracks[0]).charAt(0).toUpperCase()}
            {detail(tracks[0]).slice(1)}.
          </span>
        </p>
      ) : (
        <>
          <p className="font-semibold">Now on:</p>
          <ul aria-label="Units" className="mt-1 space-y-1">
            {tracks.map((t) => (
              <li key={t.unit}>
                <span className="font-medium">
                  Unit {t.unit}: {t.ended ? 'ended at ' : ''}
                  {nowOnWords(def, t.blockId).replace(' — ', ', ')}
                </span>
                <span className="text-ink-muted"> ({detail(t)})</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
