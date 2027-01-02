import { BRACKET_COST_SCENARIOS, bracketProfile, type BracketExecution } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { simulate } from './engine';
import { pinnedBracketInputs } from './inputs';
import {
  A,
  INSTRUMENTS,
  close,
  closes,
  compare,
  constant,
  inputs,
  leg,
  loaded,
  strategy,
} from './test-utils';

const FROM = '2024-03-04';
const hundred = { quantity: { type: 'units' as const, value: '100', rounding: 'down' as const } };
/** Buys 100 DEMO-A when the close rises above 100; sells them when it falls back below. */
const crossover = () =>
  strategy(
    compare(close(), 'gt', constant('100')),
    [leg('buy-a', hundred)],
    compare(close(), 'lt', constant('100')),
    [leg('sell-a', { side: 'sell', ...hundred })],
  );
const withCosts = (costs: BracketExecution['costs']) => ({
  ...bracketProfile('frozen_stop'),
  costs,
});
const { S1, S4 } = BRACKET_COST_SCENARIOS;

describe('pinned research costs (N1005, O1)', () => {
  it('replaces the back test settings only when the rules have bracket execution', () => {
    const given = inputs(FROM, '2024-03-08', { slippageBps: '50', commissionPerShare: '1' });
    expect(pinnedBracketInputs(undefined, given)).toBe(given);
    expect(pinnedBracketInputs({}, given)).toBe(given);
    expect(pinnedBracketInputs({ bracket: withCosts(S1) }, given)).toMatchObject({
      slippageBps: '5',
      commissionPerShare: '0',
      commissionMin: '0',
    });
  });

  it('a bracket strategy never runs through the old order rules (S4 fills: bracket/backtest.test.ts)', () => {
    // Since 3a-5, simulate hands bracket strategies to simulateBracket, which runs hourly bars only.
    const def = { ...crossover(), bracket: withCosts(S4) };
    expect(() =>
      simulate({
        definition: def,
        instruments: INSTRUMENTS,
        inputs: inputs(FROM, '2024-03-08'),
        data: loaded({ [A]: closes(FROM, [99, 101, 101, 99, 99]) }),
      }),
    ).toThrow(/Bracket execution runs on hourly bars; this run's bars are 1d/);
  });
});
