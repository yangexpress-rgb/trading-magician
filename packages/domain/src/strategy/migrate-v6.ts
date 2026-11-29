import type { MigrationNote } from './migrate-v1';

/**
 * Schema version 6 → 7: the Wheel becomes an options process (process brief
 * v0.1, ADR 0127, N417). A stored Wheel (`wheel: { units, costFloor }` with a
 * sold put and a sold call in its Entry) reads as the Wheel preset with its
 * saved values: Block 1 the put, Block 2 the call, the cost floor on Block 2,
 * and a roll (once strategy-wide) on both blocks. It behaves as before.
 * Every other definition only moves its version on. Stored versions are never
 * rewritten; every read goes through this, as with the earlier steps.
 *
 * Works on plain JSON, before the schema parses it.
 */

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

export function migrateV6(input: Json): { doc: Json; notes: MigrationNote[] } {
  const doc = structuredClone(input);
  const notes: MigrationNote[] = [];
  const wheel = doc.wheel;
  delete doc.wheel;
  if (isObj(wheel)) {
    const entry: Json = isObj(doc.entry) ? doc.entry : {};
    const orders = Array.isArray(entry.orders) ? (entry.orders as unknown[]).filter(isObj) : [];
    const sold = (right: string) =>
      orders.find((o) => o.side === 'sell_short' && isObj(o.option) && o.option.right === right)
        ?.id as string | undefined;
    const put = sold('put');
    const call = sold('call');
    const exit: Json = isObj(doc.exit) ? doc.exit : {};
    const rules = Array.isArray(exit.rules) ? (exit.rules as unknown[]).filter(isObj) : [];
    const rolls = rules.filter((r) => r.kind === 'optionRoll');
    const rest = rules.filter((r) => r.kind !== 'optionRoll');
    if (rest.length > 0) exit.rules = rest;
    else delete exit.rules;
    doc.exit = exit;
    const exitsFor = (blockId: string) =>
      rolls.length > 0
        ? { exits: rolls.map((r) => ({ ...r, id: `${String(r.id)}-${blockId}` })) }
        : {};
    const repeat = { kind: 'repeat' };
    const blocks: Json[] = [];
    if (put)
      blocks.push({
        id: put,
        ...exitsFor(put),
        on: {
          expired: repeat,
          assigned: call ? { kind: 'block', blockId: call } : repeat,
          closedEarly: repeat,
        },
      });
    if (call)
      blocks.push({
        id: call,
        costFloor: wheel.costFloor !== false,
        ...exitsFor(call),
        on: {
          expired: repeat,
          assigned: put ? { kind: 'block', blockId: put } : repeat,
          closedEarly: repeat,
        },
      });
    doc.process = { units: wheel.units, blocks };
    notes.push({
      code: 'wheel_process',
      effect: 'same',
      message:
        'The Wheel is now an options process: Block 1 sells the put, Block 2 the call against the shares, as before',
      where: 'process',
    });
  }
  doc.schemaVersion = 7;
  return { doc, notes };
}
