import { type IdFactory, randomId } from './ids';
import type { PlannedOrder, StrategyDefinition } from './schema';

/**
 * Leg ids that read as another leg (N790, spec Dec 18 P3-11). A leg's
 * internal id is fixed when the leg is made; the builder's Duplicate gives a
 * copy a fresh one (N154), but a leg made from a template and then changed
 * keeps the template's readable id. S00083's "Buy call" leg kept `wheel-put`
 * from the Wheel it started as, so logs and fills keyed by the id read as a
 * put. Only readable ids are checked (random ones say nothing), and only for
 * the words they contain that the leg contradicts: put, call, buy, sell.
 */
export interface LegIdMismatch {
  id: string;
  label: string;
  phase: 'entry' | 'exit';
  /** What the id says that the leg is not, such as "put". */
  says: string;
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function contradiction(o: PlannedOrder): string | null {
  if (UUID_SHAPE.test(o.id)) return null;
  const words = new Set(o.id.toLowerCase().split(/[^a-z]+/));
  const right = o.option?.right;
  if (words.has('put') && right !== 'put') return 'put';
  if (words.has('call') && right !== 'call') return 'call';
  if (words.has('buy') && o.side !== 'buy') return 'buy';
  if (words.has('sell') && o.side === 'buy') return 'sell';
  return null;
}

/** Every leg, in every part, whose readable id names something it is not. */
export function legIdMismatches(def: StrategyDefinition): LegIdMismatch[] {
  const parts = [def, ...(def.groups ?? [])];
  const out: LegIdMismatch[] = [];
  for (const part of parts)
    for (const phase of ['entry', 'exit'] as const)
      for (const o of part[phase].orders) {
        const says = contradiction(o);
        if (says) out.push({ id: o.id, label: o.legLabel, phase, says });
      }
  return out;
}

const REFERENCE_KEYS = new Set(['id', 'legId', 'blockId']);
const REFERENCE_LISTS = new Set(['legs', 'legOrder']);

function replaceRefs(value: unknown, from: string, to: string): unknown {
  if (Array.isArray(value)) return value.map((v) => replaceRefs(v, from, to));
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (REFERENCE_KEYS.has(k) && v === from) out[k] = to;
    else if (REFERENCE_LISTS.has(k) && Array.isArray(v))
      out[k] = v.map((x) => (x === from ? to : replaceRefs(x, from, to)));
    else out[k] = replaceRefs(v, from, to);
  }
  return out;
}

/**
 * Gives leg `legId` a fresh id and moves every reference with it: the
 * execution's leg order, timings that wait on the leg, and a process block
 * keyed by the leg (a block's first leg shares its id, so the block and the
 * targets that lead to it move too). Ids are unique in a definition, so no
 * other part can hold the old one. Unknown ids leave the definition as it is.
 */
export function renewLegId(
  def: StrategyDefinition,
  legId: string,
  ids: IdFactory = randomId,
): StrategyDefinition {
  const known = [def, ...(def.groups ?? [])].some((p) =>
    [...p.entry.orders, ...p.exit.orders].some((o) => o.id === legId),
  );
  if (!known) return def;
  return replaceRefs(def, legId, ids()) as StrategyDefinition;
}
