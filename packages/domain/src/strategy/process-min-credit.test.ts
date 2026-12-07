import { describe, expect, it } from 'vitest';
import {
  addBlockLeg,
  changeBlockAction,
  isSingleSoldOption,
  processBlocks,
  removeProcessBlock,
} from './process';
import { strategyDefinitionSchema, type StrategyDefinition } from './schema';
import { context, PAPER_ACCOUNT, STOCK_A } from './test-fixtures';
import { validateStrategy } from './validate';
import { newWheelDefinition, WHEEL_CALL_LEG_ID, WHEEL_PUT_LEG_ID } from './wheel';

/**
 * N648 (Yong, 2026-12-07): a single sold option block's minimum credit, dollars
 * a contract: the floor its entry walks to. Single Sell Put / Sell Call only.
 */
describe('minimum credit on a single sold block (N648)', () => {
  const ctx = context({ optionsTradingEnabled: true });
  const wheel = () =>
    newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 100 });
  const withMin = (def: StrategyDefinition, minCredit = '90'): StrategyDefinition => ({
    ...def,
    process: {
      ...def.process!,
      blocks: def.process!.blocks.map((b) => (b.id === WHEEL_PUT_LEG_ID ? { ...b, minCredit } : b)),
    },
  });
  const errors = (def: StrategyDefinition) =>
    validateStrategy(def, ctx).errors.filter((e) => e.code === 'process_min_credit');

  it('a single Sell Put takes it, and it parses in dollars and cents', () => {
    const def = withMin(wheel());
    expect(isSingleSoldOption(processBlocks(def)[0]!)).toBe(true);
    expect(errors(def)).toEqual([]);
    expect(strategyDefinitionSchema.safeParse(def).success).toBe(true);
    expect(strategyDefinitionSchema.safeParse(withMin(wheel(), '87.50')).success).toBe(true);
    expect(strategyDefinitionSchema.safeParse(withMin(wheel(), '0')).success).toBe(false);
    expect(strategyDefinitionSchema.safeParse(withMin(wheel(), '0.875')).success).toBe(false);
  });

  it('a sold set refuses it: sets keep their own net floor', () => {
    const one = removeProcessBlock(withMin(wheel()), WHEEL_CALL_LEG_ID);
    const spread: StrategyDefinition = {
      ...addBlockLeg(one, WHEEL_PUT_LEG_ID, 'put', () => 'long-put', 'buy'),
    };
    // addBlockLeg fits the block, so the setting goes; put it back to see the error.
    expect(spread.process!.blocks[0]!.minCredit).toBeUndefined();
    const forced = withMin(spread);
    expect(isSingleSoldOption(processBlocks(forced)[0]!)).toBe(false);
    expect(errors(forced).map((e) => e.message)).toEqual([
      'Block 1: the minimum credit is for a single block that sells a put or call',
    ]);
  });

  it('a block switched to Buy drops it', () => {
    const csp = removeProcessBlock(withMin(wheel()), WHEEL_CALL_LEG_ID);
    const bought = changeBlockAction(
      csp,
      WHEEL_PUT_LEG_ID,
      { kind: 'option', side: 'buy', right: 'put' },
      csp.entry.orders[0]!.option!,
    );
    expect(bought.process!.blocks[0]!.minCredit).toBeUndefined();
    expect(errors(withMin(bought))).toHaveLength(1);
  });
});
