import { describe, expect, it } from 'vitest';
import { migrateV6 } from './migrate-v6';
import {
  isWheelShaped,
  moveProcessBlock,
  newProcessBlock,
  processReach,
  removeProcessBlock,
  targetWords,
} from './process';
import type { ProcessTarget, StrategyDefinition } from './schema';
import { parseDefinition } from './serialize';
import { context, PAPER_ACCOUNT, STOCK_A } from './test-fixtures';
import { validateStrategy } from './validate';
import { newWheelDefinition, WHEEL_CALL_LEG_ID, WHEEL_DEFAULTS, WHEEL_PUT_LEG_ID } from './wheel';

/**
 * Options processes P1 (process brief v0.1, ADR 0127; N417 to N419): the
 * Wheel read as its preset, the process's structure checks, the C2/C4
 * warnings and the P1 Start guard.
 */

const ctx = context({ optionsTradingEnabled: true });
const wheel = () =>
  newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 730 });
const codes = (def: StrategyDefinition) => {
  const r = validateStrategy(def, ctx);
  return { errors: r.errors.map((e) => e.code), warnings: r.warnings.map((w) => w.code) };
};
const setOn = (
  def: StrategyDefinition,
  blockId: string,
  on: Partial<Record<'expired' | 'assigned' | 'closedEarly', ProcessTarget>>,
): StrategyDefinition => ({
  ...def,
  process: {
    ...def.process!,
    blocks: def.process!.blocks.map((b) =>
      b.id === blockId ? { ...b, on: { ...b.on, ...on } } : b,
    ),
  },
});
const toBlock = (blockId: string): ProcessTarget => ({ kind: 'block', blockId });

/** A Wheel as schema 6 stored it (W2, ADR 0126). */
function storedV6Wheel(roll?: number): Record<string, unknown> {
  const def = wheel() as unknown as Record<string, unknown> & { process?: unknown };
  const { process: _p, ...rest } = def;
  void _p;
  return {
    ...rest,
    schemaVersion: 6,
    exit: {
      ...(rest.exit as object),
      ...(roll ? { rules: [{ kind: 'optionRoll', id: 'wheel-roll', days: roll }] } : {}),
    },
    wheel: { units: 1, costFloor: true },
  };
}

describe('the Wheel as the preset (§4, N417)', () => {
  it('a new Wheel is the preset: Block 1 sells the put, Block 2 the call, Assigned moves between them', () => {
    const def = wheel();
    expect(isWheelShaped(def)).toBe(true);
    expect(def.process).toEqual({
      units: 1,
      blocks: [
        {
          id: WHEEL_PUT_LEG_ID,
          on: {
            expired: { kind: 'repeat' },
            assigned: toBlock(WHEEL_CALL_LEG_ID),
            closedEarly: { kind: 'repeat' },
          },
        },
        {
          id: WHEEL_CALL_LEG_ID,
          costFloor: true,
          on: {
            expired: { kind: 'repeat' },
            assigned: toBlock(WHEEL_PUT_LEG_ID),
            closedEarly: { kind: 'repeat' },
          },
        },
      ],
    });
    expect(codes(def)).toEqual({ errors: [], warnings: [] });
  });

  it('S00075-ED as saved (schema 6) opens as the preset with its saved values', () => {
    const stored = storedV6Wheel();
    const def = parseDefinition(stored);
    expect(def.schemaVersion).toBe(7);
    expect(def).not.toHaveProperty('wheel');
    expect(def.process).toEqual(wheel().process);
    expect(def.entry).toEqual(stored.entry);
    expect(def.risk).toEqual(stored.risk);
    expect(isWheelShaped(def)).toBe(true);
    expect(codes(def).errors).toEqual([]);
  });

  it('a saved roll moves onto both blocks; floor off is kept', () => {
    const stored = { ...storedV6Wheel(3), wheel: { units: 2, costFloor: false } };
    const { doc, notes } = migrateV6(stored);
    const def = parseDefinition(doc);
    expect(notes.map((n) => [n.code, n.effect])).toEqual([['wheel_process', 'same']]);
    expect(def.exit.rules).toBeUndefined();
    expect(def.process?.units).toBe(2);
    expect(def.process?.blocks.map((b) => b.exits)).toEqual([
      [{ kind: 'optionRoll', id: `wheel-roll-${WHEEL_PUT_LEG_ID}`, days: 3 }],
      [{ kind: 'optionRoll', id: `wheel-roll-${WHEEL_CALL_LEG_ID}`, days: 3 }],
    ]);
    expect(def.process?.blocks[1]?.costFloor).toBe(false);
    expect(isWheelShaped(def)).toBe(true);
  });

  it('a strategy that was never a Wheel only moves its version on', () => {
    const { process: _p, ...plain } = wheel();
    void _p;
    const { doc } = migrateV6({ ...plain, schemaVersion: 6 });
    expect(doc).not.toHaveProperty('process');
    expect(doc.schemaVersion).toBe(7);
  });
});

describe('structure (§3, §6, N418)', () => {
  it('a transition to a removed block blocks Start, naming the block', () => {
    let def = wheel();
    const third = newProcessBlock(def, WHEEL_DEFAULTS.put, () => 'b3');
    def = {
      ...def,
      entry: { ...def.entry, orders: [...def.entry.orders, third.leg] },
      process: { ...def.process!, blocks: [...def.process!.blocks, third.block] },
    };
    def = setOn(def, WHEEL_CALL_LEG_ID, { assigned: toBlock('b3') });
    def = removeProcessBlock(def, 'b3');
    const r = validateStrategy(def, ctx);
    const e = r.errors.find((x) => x.code === 'process_transition_target');
    expect(e?.message).toBe(
      'Block 2: when the call is called away leads to a block that was removed; choose another',
    );
    expect(e?.path).toEqual(['process', 'blocks', 1, 'on', 'assigned']);
  });

  it('a sold block must say where Assigned goes; a bought block has no Assigned', () => {
    const def = wheel();
    const noAssigned = {
      ...def,
      process: {
        ...def.process!,
        blocks: def.process!.blocks.map((b, i) => {
          if (i !== 0) return b;
          const { assigned: _a, ...on } = b.on;
          void _a;
          return { ...b, on };
        }),
      },
    };
    expect(codes(noAssigned).errors).toContain('process_transition_missing');
    const bought = {
      ...noAssigned,
      entry: {
        ...noAssigned.entry,
        orders: noAssigned.entry.orders.map((o) =>
          o.id === WHEEL_PUT_LEG_ID ? { ...o, side: 'buy' as const } : o,
        ),
      },
    };
    expect(codes(bought).errors).not.toContain('process_transition_missing');
  });

  it('P1 guard: any other shape saves but cannot start yet', () => {
    const one = setOn(wheel(), WHEEL_CALL_LEG_ID, { assigned: { kind: 'end' } });
    expect(isWheelShaped(one)).toBe(false);
    expect(codes(one).errors).toEqual(['process_not_runnable_yet']);
  });

  it('reorder moves a block; a process keeps at least one block', () => {
    const def = wheel();
    const moved = moveProcessBlock(def, WHEEL_CALL_LEG_ID, -1);
    expect(moved.process?.blocks.map((b) => b.id)).toEqual([WHEEL_CALL_LEG_ID, WHEEL_PUT_LEG_ID]);
    const lone = removeProcessBlock(removeProcessBlock(def, WHEEL_CALL_LEG_ID), WHEEL_PUT_LEG_ID);
    expect(lone.process?.blocks.map((b) => b.id)).toEqual([WHEEL_PUT_LEG_ID]);
    expect(targetWords(def, toBlock(WHEEL_CALL_LEG_ID))).toBe('go to Block 2 (Sell call)');
  });
});

describe('what a unit holds when it gets there (C2, C4)', () => {
  it('the preset reaches the put with no shares and the call with shares, and never ends', () => {
    expect(processReach(wheel())).toEqual({
      reached: [
        { blockId: WHEEL_PUT_LEG_ID, holding: false },
        { blockId: WHEEL_CALL_LEG_ID, holding: true },
      ],
      endHolding: [],
    });
  });

  it('C2: End after a put is assigned warns that the shares stay held', () => {
    const def = setOn(wheel(), WHEEL_PUT_LEG_ID, { assigned: { kind: 'end' } });
    const r = validateStrategy(def, ctx);
    expect(r.warnings.map((w) => w.code)).toContain('process_end_holding');
    // PF2: End after the call-away is flat, so no warning.
    const pf2 = setOn(wheel(), WHEEL_CALL_LEG_ID, { assigned: { kind: 'end' } });
    expect(codes(pf2).warnings).not.toContain('process_end_holding');
  });

  it('C4/PF5: Block 1 selling calls waits for shares; a put reached holding shares waits too', () => {
    const swapped = moveProcessBlock(wheel(), WHEEL_CALL_LEG_ID, -1);
    expect(codes(swapped).warnings).toContain('process_call_waits');
    const putAfterPut = setOn(wheel(), WHEEL_PUT_LEG_ID, { assigned: { kind: 'repeat' } });
    expect(codes(putAfterPut).warnings).toEqual(['process_put_waits']);
  });
});
