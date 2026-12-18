import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { optionStressLoss } from '../options/reserve';
import {
  addBlockLeg,
  changeBlockAction,
  hasUndefinedRisk,
  isUndefinedRiskSet,
  processBlocks,
  removeBlockLeg,
  removeProcessBlock,
  undefinedRiskLimits,
  undefinedRiskStressEstimate,
  UNDEFINED_RISK_START_REFUSAL,
} from './process';
import { soldSetReserve } from './process-run';
import type { StrategyDefinition } from './schema';
import { parseDefinition } from './serialize';
import { context, PAPER_ACCOUNT, STOCK_A } from './test-fixtures';
import { validateStrategy } from './validate';
import { newWheelDefinition, WHEEL_CALL_LEG_ID, WHEEL_PUT_LEG_ID } from './wheel';

/**
 * Undefined-risk sets, P0a (undefined-risk brief v0.2 §2, N560, ADR 0154):
 * an explicit per-block permission; with it, the "no limit" errors become a
 * standing warning, the set counts at its stress loss, and Start is refused.
 */

const ctx = context({ optionsTradingEnabled: true });
let n = 0;
const ids = () => `ur-${++n}`;

/** Sell put + Sell call on one block: a short straddle, as S00110-SD. */
function straddle(allow?: boolean): StrategyDefinition {
  const one = removeProcessBlock(
    newWheelDefinition({ underlyingId: STOCK_A, accountId: PAPER_ACCOUNT, price: 739 }),
    WHEEL_CALL_LEG_ID,
  );
  const def = addBlockLeg(one, WHEEL_PUT_LEG_ID, 'call', ids, 'sell');
  if (allow === undefined) return def;
  return {
    ...def,
    process: {
      ...def.process!,
      blocks: def.process!.blocks.map((b) => ({ ...b, allowUndefinedRisk: allow })),
    },
  };
}
const codes = (def: StrategyDefinition) => {
  const r = validateStrategy(def, ctx);
  return { errors: r.errors.map((e) => e.code), warnings: r.warnings.map((w) => w.code), r };
};

describe('stress loss (brief v0.2 §1.3, D3)', () => {
  it('one SPY straddle at 739 with SPY at 739.22: $11,110.30, the upside, credit not counted', () => {
    const legs = [
      { right: 'put' as const, strike: 739, quantity: -1 },
      { right: 'call' as const, strike: 739, quantity: -1 },
    ];
    // Up: 739.22 × 1.15 = 850.103 → call pays 111.103; down: 628.337 → put pays 110.663.
    expect(optionStressLoss(legs, '739.22').toString()).toBe('11110.3');
    // A credit doesn't lower it; a debit adds.
    expect(optionStressLoss(legs, '739.22', { debit: '-24.6' }).toString()).toBe('11110.3');
    expect(optionStressLoss(legs, '739.22', { sets: 2 }).toString()).toBe('22220.6');
  });

  it('a defined-risk set reads its payoff at the moved prices too', () => {
    // 95/90 put spread at S = 100: at 85 the spread pays its full 5 → $500.
    const legs = [
      { right: 'put' as const, strike: 95, quantity: -1 },
      { right: 'put' as const, strike: 90, quantity: 1 },
    ];
    expect(optionStressLoss(legs, 100).toString()).toBe('500');
  });
});

describe('Allow undefined risk (P0a, N560)', () => {
  it('off (absent): today’s two errors stand, word for word', () => {
    const { errors, warnings } = codes(straddle());
    expect(errors).toContain('process_set_naked_call');
    expect(errors).toContain('process_set_naked_put');
    expect(warnings).not.toContain('process_set_undefined_risk');
    expect(codes(straddle(false)).errors).toContain('process_set_naked_call');
  });

  it('on: the errors become one standing warning naming the stress loss and the Start refusal', () => {
    const { errors, warnings, r } = codes(straddle(true));
    expect(errors.filter((c) => c.startsWith('process_set_naked'))).toEqual([]);
    expect(warnings).toContain('process_set_undefined_risk');
    const msg = r.warnings.find((w) => w.code === 'process_set_undefined_risk')?.message;
    expect(msg).toBe(
      `Block 1 allows undefined risk: it sells more calls than it buys, so its loss has no limit as the price rises, and more puts than it buys, so it can lose down to a price of 0. Its loss is not capped; it counts at its stress loss, the worse of a 15.00% move either way. ${UNDEFINED_RISK_START_REFUSAL}`,
    );
    expect(UNDEFINED_RISK_START_REFUSAL).toBe('Alpaca does not accept uncovered short options.');
    const def = straddle(true);
    expect(isUndefinedRiskSet(processBlocks(def)[0]!)).toBe(true);
    expect(hasUndefinedRisk(def)).toBe(true);
    expect(hasUndefinedRisk(straddle())).toBe(false);
    // It saves and loads as set.
    expect(
      parseDefinition(JSON.parse(JSON.stringify(def))).process?.blocks[0]?.allowUndefinedRisk,
    ).toBe(true);
  });

  it('on a defined-risk set it is refused, and it goes when the set loses its second leg', () => {
    const covered = addBlockLeg(straddle(true), WHEEL_PUT_LEG_ID, 'call', ids, 'buy');
    const withPut = addBlockLeg(covered, WHEEL_PUT_LEG_ID, 'put', ids, 'buy');
    expect(codes(withPut).errors).toContain('process_undefined_risk_unused');
    const def = straddle(true);
    const second = processBlocks(def)[0]!.legs[1]!.id;
    const single = removeBlockLeg(def, WHEEL_PUT_LEG_ID, second);
    expect(processBlocks(single)[0]!.block.allowUndefinedRisk).toBeUndefined();
    const asset = changeBlockAction(def, WHEEL_PUT_LEG_ID, { kind: 'asset', side: 'buy' }, {
      right: 'put',
      strikeRule: { type: 'delta', delta: 0.3 },
      expiryRule: { targetDte: 30, minDte: 21 },
    } as never);
    expect(processBlocks(asset)[0]!.block.allowUndefinedRisk).toBeUndefined();
  });

  it('reserve: the set counts at its stress loss at the underlying’s price; without permission, none', () => {
    const legs = [
      { right: 'put' as const, strike: 739, sign: -1 as const, price: '12.30' },
      { right: 'call' as const, strike: 739, sign: -1 as const, price: '12.30' },
    ];
    const allowed = processBlocks(straddle(true))[0]!;
    expect(soldSetReserve(allowed, legs, '739.22')?.toString()).toBe('11110.3');
    expect(soldSetReserve(allowed, legs)).toBeUndefined();
    expect(soldSetReserve(processBlocks(straddle())[0]!, legs, '739.22')).toBeUndefined();
  });

  it('builder: the stress estimate at the money and limits of units × stress + 10%, rounded up', () => {
    const def = straddle(true);
    expect(undefinedRiskStressEstimate(processBlocks(def)[0]!, 739)?.toString()).toBe('11085');
    // 11,085 × 1.1 = 12,193.5 → $13,000.
    expect(undefinedRiskLimits(def, 739)).toBe('13000');
    expect(undefinedRiskLimits(straddle(), 739)).toBeUndefined();
    expect(
      new Decimal(
        undefinedRiskLimits({ ...def, process: { ...def.process!, units: 2 } }, 739)!,
      ).toString(),
    ).toBe('25000');
  });
});
