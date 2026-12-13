import { describe, expect, it } from 'vitest';
import {
  blockExitDue,
  blockExitReason,
  optionStopLevels,
  processExitWords,
  setPosition,
} from './process-run';
import {
  addBlockLeg,
  changeBlockAction,
  isSoldBlock,
  isSoldSet,
  processBlocks,
  removeProcessBlock,
} from './process';
import { processExitSchema, strategyDefinitionSchema, type StrategyDefinition } from './schema';
import { context, PAPER_ACCOUNT, STOCK_A } from './test-fixtures';
import { validateStrategy } from './validate';
import { newWheelDefinition, WHEEL_CALL_LEG_ID, WHEEL_PUT_LEG_ID } from './wheel';

/** The credit-multiple stop on a sold set (brief v0.2 §4, P1, N565, ADR 0154). */
describe('credit-multiple stop (N565)', () => {
  const stop = { kind: 'optionStop', id: 's', multiple: '2' } as const;
  const due = (priceNow: string | undefined, side: 'sell' | 'buy' = 'sell') =>
    blockExitDue({
      exits: [stop],
      side,
      openPrice: '6.20',
      priceNow,
      expiry: '2027-01-15',
      today: '2026-12-04',
    });

  it('§4 fixture: credit $6.20, M = 2.0 fires at $12.40 (inclusive); net loss there $6.20', () => {
    expect(due('12.39')).toBeUndefined();
    expect(due('12.40')).toEqual({
      kind: 'optionStop',
      multiple: '2',
      credit: '6.2',
      cost: '12.4',
    });
    expect(due('15')).toMatchObject({ kind: 'optionStop' });
    const { trigger, loss } = optionStopLevels('6.20', '2');
    expect(trigger.toFixed(2)).toBe('12.40');
    expect(loss.toFixed(2)).toBe('6.20');
  });

  it('reads the set as a whole: a straddle sold for 3.10 + 3.10 against both legs bought back', () => {
    const set = setPosition([
      { openPrice: '3.10', priceNow: '10.40', sign: -1 },
      { openPrice: '3.10', priceNow: '2.00', sign: -1 },
    ]);
    expect(set.side).toBe('sell');
    expect(set.openPrice.toString()).toBe('6.2');
    expect(set.priceNow?.toString()).toBe('12.4');
    expect(
      blockExitDue({
        exits: [stop],
        side: set.side,
        openPrice: set.openPrice,
        priceNow: set.priceNow,
        expiry: '2027-01-15',
        today: '2026-12-04',
      }),
    ).toMatchObject({ kind: 'optionStop' });
  });

  it('never fires without a price now, or on a bought position', () => {
    expect(due(undefined)).toBeUndefined();
    expect(due('20', 'buy')).toBeUndefined();
  });

  it('says what the trigger is, and calls the loss (M − 1) × credit', () => {
    const hit = due('12.40');
    if (!hit) throw new Error('expected a hit');
    expect(blockExitReason(hit, 'Block 1 (Sell put + Sell call)', true)).toBe(
      "Closed early: Block 1 (Sell put + Sell call)'s stop fired: the buy-back cost reached 2 × the credit ($12.40 against a credit of $6.20 a share; net loss $6.20 a share), so the app closes every leg of the set and the block's Closed early transition follows.",
    );
    expect(processExitWords(stop, true)).toBe(
      'Close the legs when buying them back costs 2 × the credit (a net loss of 1 × the credit)',
    );
  });

  it('takes a multiple above 1, up to 100', () => {
    expect(processExitSchema.safeParse({ ...stop, multiple: '1' }).success).toBe(false);
    expect(processExitSchema.safeParse({ ...stop, multiple: '2.5' }).success).toBe(true);
    expect(processExitSchema.safeParse({ ...stop, multiple: '101' }).success).toBe(false);
  });
});

/** N640: the stop on any sold block, a single sold leg too; still refused on a bought one. */
describe('credit-multiple stop on single sold legs (N640)', () => {
  const ctx = context({ optionsTradingEnabled: true });
  const stop = { kind: 'optionStop', id: 's', multiple: '2' } as const;
  const withStop = (def: StrategyDefinition, only?: string): StrategyDefinition => ({
    ...def,
    process: {
      ...def.process!,
      blocks: def.process!.blocks.map((b) =>
        only === undefined || b.id === only ? { ...b, exits: [...(b.exits ?? []), stop] } : b,
      ),
    },
  });
  const stopErrors = (def: StrategyDefinition) =>
    validateStrategy(def, ctx).errors.filter((e) => e.code === 'process_stop_not_sold_set');
  const wheel = () =>
    newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 100 });

  it('a cash-secured put (a single Sell Put block) takes the stop', () => {
    const csp = removeProcessBlock(wheel(), WHEEL_CALL_LEG_ID);
    const b = processBlocks(csp)[0]!;
    expect(b.legs).toHaveLength(1);
    expect(isSoldBlock(b)).toBe(true);
    expect(isSoldSet(b)).toBe(false);
    expect(stopErrors(withStop(csp))).toEqual([]);
  });

  it('both Wheel blocks (Sell Put, Sell Call) take the stop', () => {
    expect(stopErrors(withStop(wheel()))).toEqual([]);
  });

  it('a sold set keeps the stop as before', () => {
    const one = removeProcessBlock(wheel(), WHEEL_CALL_LEG_ID);
    const spread = addBlockLeg(one, WHEEL_PUT_LEG_ID, 'put', () => 'long-put', 'buy');
    const b = processBlocks(spread)[0]!;
    expect(isSoldSet(b)).toBe(true);
    expect(stopErrors(withStop(spread))).toEqual([]);
  });

  it('a bought block still refuses the stop, with the existing error', () => {
    const csp = removeProcessBlock(wheel(), WHEEL_CALL_LEG_ID);
    const bought = changeBlockAction(
      csp,
      WHEEL_PUT_LEG_ID,
      { kind: 'option', side: 'buy', right: 'put' },
      csp.entry.orders[0]!.option!,
    );
    expect(isSoldBlock(processBlocks(bought)[0]!)).toBe(false);
    expect(stopErrors(withStop(bought)).map((e) => e.message)).toEqual([
      'Block 1: the stop at a multiple of the credit is for a block that sells options',
    ]);
  });

  it('a single sold put with a 2.0× stop fires at 2 × the credit, not below', () => {
    const due = (priceNow: string) =>
      blockExitDue({
        exits: [stop],
        side: 'sell',
        openPrice: '2.00',
        priceNow,
        expiry: '2027-01-15',
        today: '2026-12-04',
      });
    expect(due('3.99')).toBeUndefined();
    const hit = due('4.00');
    expect(hit).toMatchObject({ kind: 'optionStop', credit: '2', cost: '4' });
    expect(blockExitReason(hit!, 'Block 1 (Sell put)')).toBe(
      "Closed early: Block 1 (Sell put)'s stop fired: the buy-back cost reached 2 × the credit ($4.00 against a credit of $2.00 a share; net loss $2.00 a share), so the app closes the contract and the block's Closed early transition follows.",
    );
    expect(processExitWords(stop)).toBe(
      'Close it when buying it back costs 2 × the credit (a net loss of 1 × the credit)',
    );
  });
});

/** N643: a block may set all four exits; the schema once capped the list at 3. */
describe('a block with every exit (N643)', () => {
  it('a Wheel block with target, close before expiry, roll and stop parses', () => {
    const def = newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 100 });
    const b = def.process!.blocks[0]!;
    b.exits = [
      { kind: 'optionTarget', id: 't', pct: '50' },
      { kind: 'optionDte', id: 'd', days: 7 },
      { kind: 'optionRoll', id: 'r', days: 10 },
      { kind: 'optionStop', id: 's', multiple: '2' },
    ];
    expect(strategyDefinitionSchema.safeParse(def).success).toBe(true);
    const errors = validateStrategy(def, context({ optionsTradingEnabled: true })).errors;
    expect(errors.map((e) => e.code)).not.toContain('process_stop_not_sold_set');
  });
});

/** N714, N715: the delta exit and the expiry-day close read sold legs; a block may set all six. */
describe('the missing exits on a block (N714, N715)', () => {
  const ctx = context({ optionsTradingEnabled: true });
  const legExits = [
    { kind: 'optionDelta', id: 'x', delta: '0.5' },
    { kind: 'optionPin', id: 'p', time: '15:00', bufferPct: '0' },
  ] as const;
  const csp = () =>
    removeProcessBlock(
      newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 100 }),
      WHEEL_CALL_LEG_ID,
    );
  const codes = (def: StrategyDefinition) => validateStrategy(def, ctx).errors.map((e) => e.code);

  it('a sold block takes all six exits', () => {
    const def = csp();
    def.process!.blocks[0]!.exits = [
      { kind: 'optionTarget', id: 't', pct: '50' },
      { kind: 'optionDte', id: 'd', days: 7 },
      { kind: 'optionRoll', id: 'r', days: 10 },
      { kind: 'optionStop', id: 's', multiple: '2' },
      ...legExits,
    ];
    expect(strategyDefinitionSchema.safeParse(def).success).toBe(true);
    expect(codes(def)).not.toContain('process_delta_not_sold');
    expect(codes(def)).not.toContain('process_pin_not_sold');
  });

  it('a bought block refuses both, in words', () => {
    const one = csp();
    const bought = changeBlockAction(
      one,
      WHEEL_PUT_LEG_ID,
      { kind: 'option', side: 'buy', right: 'put' },
      one.entry.orders[0]!.option!,
    );
    bought.process!.blocks[0]!.exits = [...legExits];
    const errors = validateStrategy(bought, ctx).errors.filter((e) =>
      ['process_delta_not_sold', 'process_pin_not_sold'].includes(e.code),
    );
    expect(errors.map((e) => e.message)).toEqual([
      'Block 1: the delta exit is for a block that sells options',
      'Block 1: the expiry-day close of legs in the money is for a block that sells options',
    ]);
  });
});
