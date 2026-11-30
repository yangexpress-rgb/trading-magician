import { describe, expect, it } from 'vitest';
import { planTransition } from './lifecycle';
import { newAssetBlock } from './process';
import type { PlannedOrder, StrategyDefinition } from './schema';
import { context, PAPER_ACCOUNT, STOCK_A, validDefinition } from './test-fixtures';
import { validateStrategy } from './validate';
import {
  crossUsesOptions,
  firstCrossUseLegId,
  OPTIONS_CROSS_USE_CODE,
  OPTIONS_CROSS_USE_MESSAGE,
} from './validate-options';
import { newWheelDefinition } from './wheel';

/**
 * The options cross-use warning (strategy creation brief v0.1 §3, N443,
 * ADR 0131): options legs built in the rules form warn, never block.
 */

const ctx = context({ optionsTradingEnabled: true });
const put: NonNullable<PlannedOrder['option']> = {
  right: 'put',
  strikeRule: { type: 'moneynessPct', pct: 2 },
  expiryRule: { targetDte: 3, minDte: 0 },
};
const warnings = (def: StrategyDefinition) =>
  validateStrategy(def, ctx).warnings.filter((w) => w.code === OPTIONS_CROSS_USE_CODE);

/** S00060-shaped: a rules-form strategy that sells one put to open and buys it back to close. */
function s00060Shaped(): StrategyDefinition {
  const def = validDefinition();
  def.entry.orders = [{ ...def.entry.orders[0]!, side: 'sell_short', option: put }];
  def.exit.orders = [{ ...def.exit.orders[0]!, side: 'buy_to_cover', option: put }];
  return def;
}

const wheel = () =>
  newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 730, units: 1 });

describe('options built in the rules form (N443)', () => {
  it('L3: an options leg in a blank strategy warns; removing it removes the warning', () => {
    const def = validDefinition();
    def.entry.orders[0] = {
      ...def.entry.orders[0]!,
      option: {
        right: 'call',
        strikeRule: { type: 'atm' },
        expiryRule: { targetDte: 30, minDte: 7 },
      },
    };
    expect(crossUsesOptions(def)).toBe(true);
    expect(firstCrossUseLegId(def)).toBe(def.entry.orders[0]!.id);
    expect(warnings(def)).toEqual([
      {
        severity: 'warning',
        code: OPTIONS_CROSS_USE_CODE,
        message: OPTIONS_CROSS_USE_MESSAGE,
        path: [],
      },
    ]);
    const { option: _o, ...stock } = def.entry.orders[0]!;
    void _o;
    def.entry.orders[0] = stock;
    expect(crossUsesOptions(def)).toBe(false);
    expect(warnings(def)).toEqual([]);
  });

  it('warns once for an exit-only options leg and for options mixed with shares', () => {
    const exitOnly = validDefinition();
    exitOnly.exit.orders[0] = { ...exitOnly.exit.orders[0]!, option: put };
    expect(warnings(exitOnly)).toHaveLength(1);
    expect(firstCrossUseLegId(exitOnly)).toBe(exitOnly.exit.orders[0]!.id);
    const mixed = s00060Shaped();
    mixed.entry.orders.push({ ...validDefinition().entry.orders[0]!, id: 'shares-leg' });
    expect(warnings(mixed)).toHaveLength(1);
  });

  it('the message is two sentences and says it will still run (O305)', () => {
    expect(OPTIONS_CROSS_USE_MESSAGE.split(/(?<=\.)\s/)).toHaveLength(2);
    expect(OPTIONS_CROSS_USE_MESSAGE).toMatch(/it will still run\.$/);
  });

  it('L4: an S00060-shaped strategy starts once the warning is acknowledged, like any other', () => {
    const v = validateStrategy(s00060Shaped(), ctx);
    expect(v.warnings.map((w) => w.code)).toContain(OPTIONS_CROSS_USE_CODE);
    const others = v.warnings.map((w) => w.code).filter((c) => c !== OPTIONS_CROSS_USE_CODE);
    const without = planTransition({
      from: 'under_testing',
      to: 'actively_executing',
      validation: v,
      acknowledgedWarnings: others,
      confirmed: true,
    });
    expect(without).toMatchObject({ ok: false, reason: 'unacknowledged_warnings' });
    expect(without.ok ? [] : without.details).toEqual([OPTIONS_CROSS_USE_CODE]);
    expect(
      planTransition({
        from: 'under_testing',
        to: 'actively_executing',
        validation: v,
        acknowledgedWarnings: [...others, OPTIONS_CROSS_USE_CODE],
        confirmed: true,
      }),
    ).toMatchObject({ ok: true, to: 'actively_executing' });
  });

  it('L4: the warning adds no error: errors are exactly those without the options leg check', () => {
    const def = s00060Shaped();
    expect(validateStrategy(def, ctx).errors.map((e) => e.code)).not.toContain(
      OPTIONS_CROSS_USE_CODE,
    );
  });

  it('L5: a stock-only rules strategy shows no cross-use warning', () => {
    const def = validDefinition();
    expect(crossUsesOptions(def)).toBe(false);
    expect(firstCrossUseLegId(def)).toBeUndefined();
    expect(warnings(def)).toEqual([]);
  });

  it('L6: an options process, with or without an Asset block, shows no cross-use warning', () => {
    const def = wheel();
    expect(crossUsesOptions(def)).toBe(false);
    expect(firstCrossUseLegId(def)).toBeUndefined();
    expect(warnings(def)).toEqual([]);
    const { block, leg } = newAssetBlock(def, 'buy', () => 'buy-lot');
    const withAsset: StrategyDefinition = {
      ...def,
      entry: { ...def.entry, orders: [...def.entry.orders, leg] },
      process: { ...def.process!, blocks: [...def.process!.blocks, block] },
    };
    expect(crossUsesOptions(withAsset)).toBe(false);
    expect(warnings(withAsset)).toEqual([]);
  });
});
