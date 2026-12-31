import type { ConditionGroup } from '../strategy/schema';
import type { LabEventSource } from './event';

/**
 * The ladder (design v3 §7, step 4, N975): the same event at neighbouring settings, side by side,
 * counted as a few tries. The neighbours move one number of the event at a time, one step down
 * and one step up: a whole number by 1, any other number by a fifth. The first two numbers of the
 * event are moved, so a ladder has at most four rungs beside the event as run.
 */

export const LAB_LADDER_NUMBERS = 2;
/** A ladder adds this many tries to the tally at most, however many rungs it has. */
export const LAB_LADDER_TRIES = 3;

export interface LabEventRung {
  setting: string;
  source: LabEventSource;
}

const ordinal = (k: number) => `${k}${k === 1 ? 'st' : k === 2 ? 'nd' : k === 3 ? 'rd' : 'th'}`;

const tidy = (x: number) => Number(x.toPrecision(4));

/** A number's neighbours: one step down and one up, never crossing zero. */
export function labNeighbours(v: number): number[] {
  const whole = Number.isInteger(v);
  const out = whole ? [v - 1, v + 1] : [tidy(v * 0.8), tidy(v * 1.2)];
  return out.filter((x) => x !== 0 && Math.sign(x) === Math.sign(v || x) && x !== v);
}

/** Where the event's numbers are: each comparison side's constants, in the tree's order. */
function constants(group: ConditionGroup): { path: (string | number)[]; value: number }[] {
  const out: { path: (string | number)[]; value: number }[] = [];
  const walk = (node: unknown, path: (string | number)[]) => {
    if (!node || typeof node !== 'object') return;
    const o = node as Record<string, unknown>;
    if (o.kind === 'constant' && typeof o.value === 'string') {
      const v = Number(o.value);
      if (o.value.trim() !== '' && Number.isFinite(v)) out.push({ path, value: v });
      return;
    }
    if (Array.isArray(o.children)) o.children.forEach((c, i) => walk(c, [...path, 'children', i]));
    for (const side of ['left', 'right'] as const) if (o[side]) walk(o[side], [...path, side]);
  };
  walk(group, []);
  return out;
}

function withValue(group: ConditionGroup, path: (string | number)[], value: number) {
  const copy = structuredClone(group) as unknown as Record<string, unknown>;
  let at: Record<string, unknown> = copy;
  for (const k of path) at = (at as Record<string | number, unknown>)[k] as Record<string, unknown>;
  at.value = String(value);
  return copy as unknown as ConditionGroup;
}

/** The ladder's rungs beside the event as run (without it), each with its own source. */
export function labEventRungs(source: LabEventSource): LabEventRung[] {
  const base: LabEventSource = { ...source };
  delete base.ladder;
  const rungs: LabEventRung[] = [];
  constants(source.event)
    .slice(0, LAB_LADDER_NUMBERS)
    .forEach((c, k) => {
      for (const v of labNeighbours(c.value))
        rungs.push({
          setting: `the ${ordinal(k + 1)} number ${c.value} → ${v}`,
          source: { ...base, event: withValue(source.event, c.path, v) },
        });
    });
  return rungs;
}

/** The tries a ladder of so many rungs (the event as run among them) adds to the tally. */
export const labLadderTries = (rungs: number) => Math.max(1, Math.min(rungs, LAB_LADDER_TRIES));
