import { describe, expect, it } from 'vitest';
import {
  addBlockLeg,
  blockActionWords,
  changeBlockAction,
  isSoldSet,
  outcomesOf,
  outcomeWordsOf,
  processBlocks,
  processReach,
  removeBlockLeg,
  removeProcessBlock,
  setLegSide,
} from './process';
import { outcomePastWords } from './process-run';
import type { StrategyDefinition } from './schema';
import { parseDefinition } from './serialize';
import { context, CAPS, PAPER_ACCOUNT, STOCK_A } from './test-fixtures';
import { validateStrategy } from './validate';
import { newWheelDefinition, WHEEL_CALL_LEG_ID, WHEEL_DEFAULTS, WHEEL_PUT_LEG_ID } from './wheel';

/**
 * Sold sets, SS1 (sold-set design v0.1, accepted by Yong 2026-11-29; N431,
 * N432): a set may sell legs, defined risk only, on a spreads account; the
 * shares an assigned put delivers are sold or held; sold sets save but don't
 * start until SS2. SF8 is the validation fixture.
 */

const ctx = context({ optionsTradingEnabled: true });
const codes = (def: StrategyDefinition, c = ctx) => {
  const r = validateStrategy(def, c);
  return { errors: r.errors.map((e) => e.code), warnings: r.warnings.map((w) => w.code) };
};
let n = 0;
const ids = () => `leg-${++n}`;

/** One block: Sell put + Buy put, a put credit spread. */
function putSpread(): StrategyDefinition {
  const one = removeProcessBlock(
    newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 730 }),
    WHEEL_CALL_LEG_ID,
  );
  return addBlockLeg(one, WHEEL_PUT_LEG_ID, 'put', ids, 'buy');
}

/** Sell put + Buy put + Sell call + Buy call: an iron condor. */
function condor(): StrategyDefinition {
  const a = addBlockLeg(putSpread(), WHEEL_PUT_LEG_ID, 'call', ids, 'sell');
  return addBlockLeg(a, WHEEL_PUT_LEG_ID, 'call', ids, 'buy');
}

const block = (def: StrategyDefinition) => processBlocks(def)[0]!;

describe('sold sets in a block (SS1, N431)', () => {
  it('a put credit spread is a sold set with three outcomes, Assigned among them', () => {
    const def = putSpread();
    const b = block(def);
    expect(isSoldSet(b)).toBe(true);
    expect(blockActionWords(b)).toBe('Sell put + Buy put');
    expect(outcomesOf(b)).toEqual(['expired', 'assigned', 'closedEarly']);
    expect(outcomeWordsOf(b, 'expired')).toBe('When the legs reach expiry');
    expect(outcomeWordsOf(b, 'assigned')).toBe('When a leg is assigned');
    expect(outcomeWordsOf(b, 'closedEarly')).toBe('When the legs are closed early');
    expect(outcomePastWords(b, 'assigned')).toBe('a leg of the set was assigned');
    // The single Sell put's Assigned is kept where it led.
    expect(b.block.on.assigned).toEqual({ kind: 'block', blockId: WHEEL_CALL_LEG_ID });
    // It saves and loads as it was.
    expect(parseDefinition(JSON.parse(JSON.stringify(def))).process?.blocks[0]).toEqual(b.block);
  });

  it('SF8: defined risk saves; a naked leg in a set is refused; a sold set can’t start yet', () => {
    const spread = codes(putSpread()).errors;
    expect(spread).toContain('process_sold_set_start');
    expect(spread).not.toContain('process_set_naked_put');
    expect(spread).not.toContain('process_set_sell');
    const ic = codes(condor()).errors;
    expect(ic.filter((c) => c.startsWith('process_set_naked'))).toEqual([]);
    expect(blockActionWords(block(condor()))).toBe('Sell put + Buy put + Sell call + Buy call');

    // The put's long leg sold too: two puts sold, none bought.
    const def = putSpread();
    const second = block(def).legs[1]!.id;
    const naked = setLegSide(def, WHEEL_PUT_LEG_ID, second, 'sell');
    expect(codes(naked).errors).toContain('process_set_naked_put');
    // A call sold with no call bought.
    const call = addBlockLeg(putSpread(), WHEEL_PUT_LEG_ID, 'call', ids, 'sell');
    const r = validateStrategy(call, ctx);
    expect(r.errors.map((e) => e.code)).toContain('process_set_naked_call');
    expect(r.errors.find((e) => e.code === 'process_set_naked_call')?.message).toBe(
      'Block 1 sells more calls than it buys, so its loss has no limit as the price rises: buy a call for each call the set sells',
    );
  });

  it('SF8: a sold set needs a spreads account (options level 3)', () => {
    const level2 = context({
      optionsTradingEnabled: true,
      accounts: new Map([
        [
          PAPER_ACCOUNT,
          {
            nickname: 'Paper',
            mode: 'paper',
            isActive: true,
            capabilities: { ...CAPS, optionsLevel: 2 },
          },
        ],
      ]),
    });
    expect(codes(putSpread(), level2).errors).toContain('options_level');
    // A bought set needs level 2 only, as before.
    const bought = setLegSide(putSpread(), WHEEL_PUT_LEG_ID, WHEEL_PUT_LEG_ID, 'buy');
    expect(isSoldSet(block(bought))).toBe(false);
    expect(codes(bought, level2).errors).not.toContain('options_level');
  });

  it('a leg’s side follows the editor; Assigned and the shares’ choice follow the legs', () => {
    const def = { ...putSpread() };
    const p = def.process!;
    const held: StrategyDefinition = {
      ...def,
      process: { ...p, blocks: [{ ...p.blocks[0]!, assignedShares: 'hold' }] },
    };
    expect(codes(held).errors).not.toContain('process_assigned_shares');
    // Every leg bought: no Assigned, no shares' choice.
    const bought = setLegSide(held, WHEEL_PUT_LEG_ID, WHEEL_PUT_LEG_ID, 'buy');
    expect(block(bought).block.on.assigned).toBeUndefined();
    expect(block(bought).block.assignedShares).toBeUndefined();
    expect(outcomesOf(block(bought))).toEqual(['expired', 'closedEarly']);
    // Sold again: Assigned comes back, repeating the block until chosen.
    const sold = setLegSide(bought, WHEEL_PUT_LEG_ID, WHEEL_PUT_LEG_ID, 'sell');
    expect(block(sold).block.on.assigned).toEqual({ kind: 'repeat' });
    // Back to one leg: a single Sell put, no shares' choice (it always holds).
    const one = removeBlockLeg(held, WHEEL_PUT_LEG_ID, block(held).legs[1]!.id);
    expect(block(one).block.legs).toBeUndefined();
    expect(block(one).block.assignedShares).toBeUndefined();
    expect(block(one).block.on.assigned).toBeDefined();
    // The choice set on a block that isn't a sold set is refused.
    const wrong: StrategyDefinition = {
      ...one,
      process: {
        ...one.process!,
        blocks: [{ ...one.process!.blocks[0]!, assignedShares: 'sell' }],
      },
    };
    expect(codes(wrong).errors).toContain('process_assigned_shares');
  });

  it('changing a set’s first leg keeps its other legs; an Asset block drops them', () => {
    const def = putSpread();
    const call = changeBlockAction(
      def,
      WHEEL_PUT_LEG_ID,
      { kind: 'option', side: 'sell', right: 'call' },
      WHEEL_DEFAULTS.put,
    );
    expect(block(call).legs).toHaveLength(2);
    expect(blockActionWords(block(call))).toBe('Sell call + Buy put');
    const asset = changeBlockAction(
      def,
      WHEEL_PUT_LEG_ID,
      { kind: 'asset', side: 'buy' },
      WHEEL_DEFAULTS.put,
    );
    expect(block(asset).block.legs).toBeUndefined();
    expect(block(asset).block.assignedShares).toBeUndefined();
  });

  it('holding a sold set’s put shares reaches the next block holding a lot (D1)', () => {
    const def = putSpread();
    const p = def.process!;
    const sell = processReach(def).reached;
    expect(sell.every((r) => !r.holding)).toBe(true);
    const held: StrategyDefinition = {
      ...def,
      process: {
        ...p,
        blocks: [
          {
            ...p.blocks[0]!,
            assignedShares: 'hold',
            on: { ...p.blocks[0]!.on, assigned: { kind: 'end' } },
          },
        ],
      },
    };
    expect(processReach(held).endHolding).toEqual([
      { fromBlockId: WHEEL_PUT_LEG_ID, outcome: 'assigned' },
    ]);
    expect(codes(held).warnings).toContain('process_end_holding');
  });

  it('the Wheel preset is unchanged', () => {
    const w = newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 730 });
    const c = codes(w);
    expect(c.errors).toEqual([]);
    expect(processBlocks(w).map((b) => outcomesOf(b))).toEqual([
      ['expired', 'assigned', 'closedEarly'],
      ['expired', 'assigned', 'closedEarly'],
    ]);
  });
});
