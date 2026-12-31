import { z } from 'zod';
import { CONTEXT_INSTRUMENT_ID } from '../strategy/evaluate';
import { LabEventSource } from './event';
import { LabWin } from './objective';
import { LabEventRunResult, LabEventYardstick } from './result';

/**
 * A saved event of "After an event I choose" (design v3 §6 and §7, step 4, N974): frozen with the
 * server's time, its definition and code version, in an append-only cloud table. Its lockbox
 * opens once per family of events, and only once the lockbox holds 30 events; each night the
 * ML host works it out on the new bars for its forward record.
 */

/** The lockbox opening stays closed while the lockbox holds fewer events than this (v3 §6). */
export const LAB_EVENT_LOCKBOX_MIN = 30;

const num = z.number().refine(Number.isFinite, 'Must be a finite number');
const numOrNull = num.nullable();

/** What a saved event keeps: the event and the settings it was judged under. */
export const LabSavedEventDefinition = z.object({
  source: LabEventSource,
  period: z.enum(['day', '1h', '5m', '1m']),
  win: LabWin,
  costs: z.object({ slippageBps: z.number() }),
  searchFrom: z.string(),
  searchTo: z.string(),
  lockbox: z.object({ from: z.string(), to: z.string() }),
});
export type LabSavedEventDefinition = z.infer<typeof LabSavedEventDefinition>;

/**
 * The family of an event (v3 §6): the same event at neighbouring settings is one family. The
 * event's tree with its numbers (constants and indicator settings) and the builder's ids taken
 * out, the instruments by ticker, where it is looked for, what is watched, how it is counted and
 * the bar. Two events of one family differ only in their numbers, the window and the win.
 */
export function labEventFamily(source: LabEventSource, period: 'day' | '1h' | '5m' | '1m'): string {
  const ticker = (id: string) =>
    id === CONTEXT_INSTRUMENT_ID ? 'each' : (source.symbols[id] ?? 'other');
  const walk = (v: unknown, key?: string): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v === null || typeof v !== 'object') {
      if (key === 'value' || key === 'offset' || typeof v === 'number') return '#';
      return v;
    }
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) {
      if (k === 'id') continue;
      const x = (v as Record<string, unknown>)[k];
      if (k === 'instrumentId') out[k] = ticker(String(x));
      else if (k === 'params' && x && typeof x === 'object')
        out[k] = Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((p) => {
              const pv = (x as Record<string, unknown>)[p];
              return [p, typeof pv === 'number' ? '#' : pv];
            }),
        );
      else out[k] = walk(x, k);
    }
    return out;
  };
  return JSON.stringify({
    event: walk(source.event),
    on: source.on,
    watch: source.watch,
    count: source.count,
    period,
  });
}

/** The lockbox's answer for a saved event: the count and the first screen's figures there. */
export const LabEventLockboxResult = z.object({
  from: z.string(),
  to: z.string(),
  count: LabEventRunResult.shape.count,
  verdict: LabEventRunResult.shape.verdict,
  yardsticks: z.array(LabEventYardstick).max(2),
  move: numOrNull,
  spikeShare: numOrNull,
  engine: z.string().max(60),
});
export type LabEventLockboxResult = z.infer<typeof LabEventLockboxResult>;

/** One line of a forward record: an event first seen, its outcome once known, or gone. */
export const LabEventForwardRow = z.object({
  symbol: z.string().max(12),
  /** The event bar. */
  day: z.string(),
  kind: z.enum(['seen', 'outcome', 'gone']),
  /** The move over the window from the next bar's open, once the window is complete. */
  move: numOrNull,
});
export type LabEventForwardRow = z.infer<typeof LabEventForwardRow>;

/** What the ML host is handed for a saved event (fetch kind `lab_runs`, field `events`). */
export const LabSavedEventTask = z.object({
  id: z.uuid(),
  runId: z.uuid(),
  runNo: z.number().int(),
  engine: z.string(),
  savedAt: z.string(),
  definition: LabSavedEventDefinition,
  /** The lockbox's latest count, or null before the first. */
  lockboxCount: z.object({ events: z.number().int(), at: z.string() }).nullable(),
  /** A lockbox opening waiting for its answer. */
  opening: z.object({ id: z.uuid() }).nullable(),
  /** The forward record so far, each event's latest line; and when it was last brought up to date. */
  forward: z.object({
    at: z.string().nullable(),
    events: z.array(LabEventForwardRow).max(5_000),
  }),
});
export type LabSavedEventTask = z.infer<typeof LabSavedEventTask>;

/** The ML host's answers for a saved event (push kind `lab_event_update`). */
export const LabEventUpdatePush = z.object({
  savedEventId: z.uuid(),
  madeAt: z.iso.datetime(),
  /** The code that worked it out: a forward record flags a change from the frozen one. */
  engine: z.string().max(60),
  update: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('lockbox_count'),
      events: z.number().int(),
      apart: z.number().int(),
      years: z.number().int(),
    }),
    z.object({
      kind: z.literal('lockbox_result'),
      openingId: z.uuid(),
      result: LabEventLockboxResult.nullable(),
      error: z.string().max(500).nullable(),
    }),
    z.object({
      kind: z.literal('forward'),
      /** The bars it was worked out on: from the day after the lockbox (or the save) to here. */
      from: z.string(),
      to: z.string(),
      rows: z.array(LabEventForwardRow).max(5_000),
    }),
  ]),
});
export type LabEventUpdatePush = z.infer<typeof LabEventUpdatePush>;
