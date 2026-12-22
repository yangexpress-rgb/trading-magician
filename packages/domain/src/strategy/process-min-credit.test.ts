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
    // N805: $0.00 is allowed (no debit); a negative one is not.
    expect(strategyDefinitionSchema.safeParse(withMin(wheel(), '0')).success).toBe(true);
    expect(strategyDefinitionSchema.safeParse(withMin(wheel(), '-1')).success).toBe(false);
    expect(strategyDefinitionSchema.safeParse(withMin(wheel(), '0.875')).success).toBe(false);
  });

  it('N805: a sold set takes it as its minimum net credit, and keeps it as legs are added', () => {
    const one = removeProcessBlock(withMin(wheel(), '0'), WHEEL_CALL_LEG_ID);
    const spread: StrategyDefinition = {
      ...addBlockLeg(one, WHEEL_PUT_LEG_ID, 'put', () => 'long-put', 'buy'),
    };
    expect(spread.process!.blocks[0]!.minCredit).toBe('0');
    expect(isSingleSoldOption(processBlocks(spread)[0]!)).toBe(false);
    expect(errors(spread)).toEqual([]);
  });

  it('a set that sells nothing refuses it', () => {
    const csp = removeProcessBlock(withMin(wheel()), WHEEL_CALL_LEG_ID);
    const bought = changeBlockAction(
      csp,
      WHEEL_PUT_LEG_ID,
      { kind: 'option', side: 'buy', right: 'put' },
      csp.entry.orders[0]!.option!,
    );
    const set = addBlockLeg(bought, WHEEL_PUT_LEG_ID, 'call', () => 'long-call', 'buy');
    expect(errors(withMin(set)).map((e) => e.message)).toEqual([
      'Block 1: the minimum credit is for a block that sells an option',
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
