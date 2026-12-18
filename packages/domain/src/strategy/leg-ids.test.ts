import { describe, expect, it } from 'vitest';
import { sequentialIds } from './ids';
import { legIdMismatches, renewLegId } from './leg-ids';
import { blockLegIds } from './process';
import type { StrategyDefinition } from './schema';
import { context, PAPER_ACCOUNT, STOCK_A } from './test-fixtures';
import { validateStrategy } from './validate';
import { newWheelDefinition, WHEEL_PUT_LEG_ID } from './wheel';

const wheel = () =>
  newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 730, units: 1 });

/** S00083: a Wheel turned into a straddle, its first leg now a bought call. */
function straddleFromWheel(): StrategyDefinition {
  const def = wheel();
  const [put] = def.entry.orders;
  if (!put?.option) throw new Error('fixture');
  return {
    ...def,
    entry: {
      ...def.entry,
      orders: [
        {
          ...put,
          legLabel: 'Buy call',
          side: 'buy',
          option: { ...put.option, right: 'call' },
        },
        ...def.entry.orders.slice(1),
      ],
    },
  };
}

describe('copied leg ids (N790)', () => {
  it('finds a leg whose readable id names something else', () => {
    expect(legIdMismatches(wheel())).toEqual([]);
    expect(legIdMismatches(straddleFromWheel())).toEqual([
      { id: WHEEL_PUT_LEG_ID, label: 'Buy call', phase: 'entry', says: 'put' },
    ]);
  });

  it('gives the leg a new id and moves its block and references with it', () => {
    const def = straddleFromWheel();
    const renewed = renewLegId(def, WHEEL_PUT_LEG_ID, sequentialIds('fresh'));
    expect(renewed.entry.orders[0]?.id).toBe('fresh1');
    expect(JSON.stringify(renewed)).not.toContain(`"${WHEEL_PUT_LEG_ID}"`);
    const block = renewed.process?.blocks[0];
    expect(block?.id).toBe('fresh1');
    expect(block && blockLegIds(block)[0]).toBe('fresh1');
    expect(legIdMismatches(renewed)).toEqual([]);
    // Still a valid strategy, with the same number of issues as before.
    const codes = (d: StrategyDefinition) =>
      validateStrategy(d, context()).errors.map((e) => e.code);
    expect(codes(renewed)).toEqual(codes(def));
  });

  it('leaves the definition alone for an id that is not a leg', () => {
    const def = straddleFromWheel();
    expect(renewLegId(def, 'no-such-leg')).toBe(def);
  });
});
