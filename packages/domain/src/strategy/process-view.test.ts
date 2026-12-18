import { describe, expect, it } from 'vitest';
import { addBlockLeg, changeBlockAction } from './process';
import {
  causeWords,
  nowOnWords,
  outcomePastWords,
  processExitWords,
  trackWaitWords,
} from './process-run';
import { newWheelDefinition, WHEEL_CALL_LEG_ID, WHEEL_DEFAULTS, WHEEL_PUT_LEG_ID } from './wheel';
import { processBlocks } from './process';

/** The run view's words (process brief v0.1 §6, ADR 0127 P3, N429). */

const wheel = () =>
  newWheelDefinition({
    underlyingId: '00000000-0000-4000-8000-000000000001',
    accountId: '00000000-0000-4000-8000-000000000002',
    price: 730,
  });

function setAndAsset() {
  const bought = changeBlockAction(
    wheel(),
    WHEEL_PUT_LEG_ID,
    { kind: 'option', side: 'buy', right: 'call' },
    WHEEL_DEFAULTS.put,
  );
  const straddle = addBlockLeg(bought, WHEEL_PUT_LEG_ID, 'put', () => 'leg-2');
  return changeBlockAction(
    straddle,
    WHEEL_CALL_LEG_ID,
    { kind: 'asset', side: 'sell' },
    WHEEL_DEFAULTS.call,
  );
}

describe('the run view in words (N429)', () => {
  it('names the block a unit is on and the outcome that brought it, past tense', () => {
    const def = wheel();
    expect(nowOnWords(def, WHEEL_CALL_LEG_ID)).toBe('Block 2 — Sell call');
    expect(nowOnWords(def, 'gone')).toBe('a removed block');
    expect(causeWords(def, { outcome: 'assigned', fromBlockId: WHEEL_PUT_LEG_ID })).toBe(
      'the put was assigned at Block 1 (Sell put)',
    );
    expect(causeWords(def, { outcome: 'assigned', fromBlockId: WHEEL_CALL_LEG_ID })).toBe(
      'the call was called away at Block 2 (Sell call)',
    );
    expect(causeWords(def, { outcome: 'closedEarly', fromBlockId: WHEEL_PUT_LEG_ID })).toBe(
      'the put was bought back early at Block 1 (Sell put)',
    );
    const [put] = processBlocks(def);
    expect(outcomePastWords(put!, 'expired')).toBe('the put expired worthless');
  });

  it('a set, a bought leg and an Asset block have their own words', () => {
    const def = setAndAsset();
    const [set, asset] = processBlocks(def);
    expect(outcomePastWords(set!, 'expired')).toBe('the legs reached expiry');
    expect(outcomePastWords(set!, 'closedEarly')).toBe('the legs were sold early');
    expect(outcomePastWords(asset!, 'filled')).toBe('the shares were sold');
    const bought = processBlocks(
      changeBlockAction(
        wheel(),
        WHEEL_PUT_LEG_ID,
        { kind: 'option', side: 'buy', right: 'call' },
        WHEEL_DEFAULTS.put,
      ),
    )[0]!;
    expect(outcomePastWords(bought, 'expired')).toBe('the call reached expiry');
    expect(outcomePastWords(bought, 'closedEarly')).toBe('the call was sold early');
  });

  it('says what an open position still waits for (D4, D5)', () => {
    const def = setAndAsset();
    const base = { unit: 1, since: '2026-12-01T15:00:00Z', lots: 0 };
    expect(
      trackWaitWords(def, {
        ...base,
        blockId: WHEEL_PUT_LEG_ID,
        open: { attempt: 1, slot: 0, topUp: ['leg-2'] },
      }),
    ).toBe("the put leg didn't fill; placed again at the next decision");
    expect(
      trackWaitWords(def, {
        ...base,
        blockId: WHEEL_CALL_LEG_ID,
        open: { attempt: 2, slot: 0, asset: { shares: 100, done: 40 } },
      }),
    ).toBe('40 of 100 shares sold; the rest goes at the next decision');
    expect(
      trackWaitWords(def, {
        ...base,
        blockId: WHEEL_CALL_LEG_ID,
        open: { attempt: 2, slot: 0, asset: { shares: 100, done: 100 } },
      }),
    ).toBeUndefined();
    expect(trackWaitWords(def, { ...base, blockId: WHEEL_PUT_LEG_ID })).toBeUndefined();
  });

  it('puts the exits in words', () => {
    expect(processExitWords({ kind: 'optionTarget', id: 'a', pct: '50' })).toBe(
      'Close it at a profit of 50.00% of the premium',
    );
    expect(processExitWords({ kind: 'optionDte', id: 'b', days: 1 }, true)).toBe(
      'Close the legs 1 day before expiry',
    );
    expect(processExitWords({ kind: 'optionRoll', id: 'c', days: 5 })).toBe(
      'Roll it 5 days before expiry',
    );
  });
});
