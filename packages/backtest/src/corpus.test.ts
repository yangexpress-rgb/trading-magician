import { parseDefinition } from '@tm/domain';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { behaviour, decode } from './corpus-codec';
import { simulate, type SimulationInput } from './engine';
import { checkRunTimeline } from './timeline-check';

/**
 * Every fixture strategy the back-test suite ran before the Strategy Lab
 * simplification (main 5bc70be), with its exact inputs and data, recorded as
 * the stored (schema version 1) definition and the behaviour fingerprint of
 * its result. Each one is read through the schema migrations and back tested
 * again: it must decide, trade and report exactly as it did.
 */
interface Run {
  test: string;
  behaviour: string;
  input: Record<string, unknown> & { data: Record<string, unknown> };
}
interface Corpus {
  recordedAt: string;
  runs: Run[];
  blobs: Record<string, unknown>;
}

const corpus = JSON.parse(
  gunzipSync(readFileSync(new URL('./fixtures/corpus-v1.json.gz', import.meta.url))).toString(),
) as Corpus;

function rebuild(run: Run): SimulationInput {
  const data: Record<string, unknown> = { ...run.input.data };
  for (const key of ['series', 'fundamentals', 'options'])
    if (data[key])
      data[key] = {
        $m: (data[key] as { $refs: [string, string][] }).$refs.map(([k, h]) => [
          k,
          corpus.blobs[h],
        ]),
      };
  const input = decode({ ...run.input, data }) as SimulationInput;
  const definition = parseDefinition(run.input.definition);
  // Schema 6 gives every stored strategy the 1% strategy trailing stop (ADR 0099), on
  // purpose; with it switched off, everything else must still behave exactly as before.
  delete definition.risk.trailingStopPct;
  return { ...input, definition };
}

/** Runs whose result changes on purpose, with the reason (see docs/adr). */
const EXPECTED_CHANGES: Record<number, string> = {
  20: 'ADR 0138: its $5,000 legs are sized at the fill price, not the signal close, so a leg buys a share more or less when the price moved by a share or more',
  21: 'ADR 0067: daily-bar rules on an hourly run now check Entry once a day after the close, not every hourly bar',
  45: "ADR 0113: an order decided at the close is no longer collar-canceled for the next open gapping; the anchor is that session's own first price",
  55: 'ADR 0113: as #45 (the decided-at-close order now fills at the gapped open)',
};

describe('every recorded fixture strategy back tests as before (corpus)', () => {
  it.each(corpus.runs.map((r, i) => [i, r.test || '(module level)', r] as const))(
    '#%i %s',
    (i, _name, run) => {
      const input = rebuild(run);
      const r = simulate(input);
      // Every fixture's position timeline adds up (ADR 0133, N452).
      checkRunTimeline(r, input.inputs.initialCapital, input.inputs.interval === '1d');
      if (EXPECTED_CHANGES[i]) expect(behaviour(r)).not.toBe(run.behaviour);
      else expect(behaviour(r)).toBe(run.behaviour);
    },
  );
});
