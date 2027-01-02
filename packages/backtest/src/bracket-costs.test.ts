import { HOURLY_PULLBACK_BRACKET, type BracketExecution } from '@tm/domain';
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
  ...HOURLY_PULLBACK_BRACKET,
  costs,
});
/** Research cost scenarios S0–S4 (spec v0.3 section 11, Yong 2 Jan 2027), as pinned in the rules. */
const S1 = { commissionPerShare: '0', commissionMin: '0', slippageBps: '5' };
const S4 = { commissionPerShare: '0.0035', commissionMin: '0', slippageBps: '5' };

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

  it('S4: 100 shares in and 100 out cost $0.70 in commission, at the pinned 5 bps', () => {
    const base = crossover();
    const def = {
      ...base,
      risk: { ...base.risk, maxOrderNotional: '20000', maxStrategyExposure: '20000' },
      bracket: withCosts(S4),
    };
    const r = simulate({
      definition: def,
      instruments: INSTRUMENTS,
      // The back test's own settings are ignored for a bracket strategy.
      inputs: inputs(FROM, '2024-03-08', {
        slippageBps: '50',
        commissionPerShare: '1',
        commissionMin: '5',
      }),
      data: loaded({ [A]: closes(FROM, [99, 101, 101, 99, 99]) }),
    });
    expect(r.fills.map((f) => [f.side, f.quantity, f.commission])).toEqual([
      ['buy', '100', '0.35'],
      ['sell', '100', '0.35'],
    ]);
    expect(r.metrics.commission).toBe('0.7');
    // 5 bps: bought at 101 × 1.0005, sold at 99 × 0.9995.
    expect(r.fills.map((f) => f.price)).toEqual(['101.0505', '98.9505']);
  });
});
