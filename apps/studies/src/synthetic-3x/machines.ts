import { createHash } from 'node:crypto';
import { parseMachineDefinition, type MachineDefinition } from '@tm/domain';
import { DEFINITIONS } from './definitions';
import s00123 from './s00123.json' with { type: 'json' };
import s00127 from './s00127.json' with { type: 'json' };

/**
 * S00123 and S00127 as saved on staging (read on Jan 1 2027), with the instruments written as
 * their symbols and each condition node's id left out; `machineOf` puts the app's ids back.
 * The study's check runs them on the real bars of slice 0's windows beside the app's own runs.
 */
export const MACHINES = { S00123: s00123, S00127: s00127 } as const;
export type MachineName = keyof typeof MACHINES;
export const MACHINE_NAMES = Object.keys(MACHINES) as MachineName[];

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
const SYMBOLS = DEFINITIONS.ids as Record<string, string>;

/** Walks a JSON value, letting `fn` rewrite each object after its children. */
function mapObjects(v: Json, fn: (o: { [k: string]: Json }) => { [k: string]: Json }): Json {
  if (Array.isArray(v)) return v.map((x) => mapObjects(x, fn));
  if (v && typeof v === 'object') {
    const out: { [k: string]: Json } = {};
    for (const [k, x] of Object.entries(v)) out[k] = mapObjects(x, fn);
    return fn(out);
  }
  return v;
}

const READS = new Set(['market', 'indicator', 'metric']);

/** The fixture with the app's instrument ids, node ids and the daily interval filled in. */
export function machineOf(name: MachineName): MachineDefinition {
  let n = 0;
  const filled = mapObjects(structuredClone(MACHINES[name]) as Json, (o) => {
    const out = { ...o };
    for (const key of ['instrumentId'] as const) {
      const v = out[key];
      if (typeof v === 'string' && SYMBOLS[v]) out[key] = SYMBOLS[v];
    }
    if (Array.isArray(out.instrumentIds))
      out.instrumentIds = out.instrumentIds.map((v) =>
        typeof v === 'string' && SYMBOLS[v] ? SYMBOLS[v] : v,
      );
    const kind = out.kind;
    const isNode =
      typeof kind === 'string' && kind !== 'go' && kind !== 'stay' && kind !== 'signals';
    if (isNode && out.id === undefined) out.id = `n${++n}`;
    if ((kind === 'market' || kind === 'indicator') && out.interval === undefined)
      out.interval = '1d';
    return out;
  });
  return parseMachineDefinition(filled);
}

/** sha256 of a definition's canonical JSON, to name what ran. */
export function definitionHash(def: MachineDefinition): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canon((v as Record<string, unknown>)[k])]),
          )
        : v;
  return createHash('sha256')
    .update(JSON.stringify(canon(def)))
    .digest('hex');
}

/**
 * The delay curve (slice 0): every read `k` sessions older, so each decision acts on what the
 * market showed k sessions before. k = 0 is the machine as it is.
 */
export function delayed(def: MachineDefinition, k: number): MachineDefinition {
  if (k === 0) return def;
  return mapObjects(structuredClone(def) as unknown as Json, (o) => {
    if (typeof o.kind !== 'string' || !READS.has(o.kind)) return o;
    const offset = typeof o.offset === 'number' ? o.offset : 0;
    return { ...o, offset: offset + k };
  }) as unknown as MachineDefinition;
}

/**
 * The machine with no price collar. With fills at the next close, the collar's 5% test would
 * compare a whole day's move instead of the overnight gap it was written for.
 */
export function withoutCollar(def: MachineDefinition): MachineDefinition {
  const risk = { ...def.risk };
  delete (risk as { priceCollarPct?: string }).priceCollarPct;
  return { ...def, risk };
}

/**
 * Each read of `ids` moved to a read copy (`copyOf(id)`), so the traded series can be changed
 * (the before-the-close estimate) while every condition still reads the real bars.
 */
export function readsFrom(
  def: MachineDefinition,
  ids: readonly string[],
  copyOf: (id: string) => string,
): MachineDefinition {
  const moved = new Set(ids);
  return mapObjects(structuredClone(def) as unknown as Json, (o) => {
    if (typeof o.kind !== 'string' || !READS.has(o.kind)) return o;
    const id = o.instrumentId;
    return typeof id === 'string' && moved.has(id) ? { ...o, instrumentId: copyOf(id) } : o;
  }) as unknown as MachineDefinition;
}

/** Every instrument a definition reads, once. */
export function readIds(def: MachineDefinition): string[] {
  const out = new Set<string>();
  mapObjects(structuredClone(def) as unknown as Json, (o) => {
    if (typeof o.kind === 'string' && READS.has(o.kind) && typeof o.instrumentId === 'string')
      out.add(o.instrumentId);
    return o;
  });
  return [...out];
}
