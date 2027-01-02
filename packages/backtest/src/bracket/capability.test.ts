import { bracketProfile } from '@tm/domain';
import { describe, expect, it } from 'vitest';
import { BRACKET_PARTS_BUILT, bracketCapabilityProblem, bracketPartsNeeded } from './capability';

const allBuilt = Object.fromEntries(
  Object.keys(BRACKET_PARTS_BUILT).map((k) => [k, true]),
) as Record<keyof typeof BRACKET_PARTS_BUILT, boolean>;

describe('bracket capability guard (N1005)', () => {
  it('never touches a strategy without bracket settings', () => {
    expect(bracketCapabilityProblem(undefined)).toBeUndefined();
    expect(bracketCapabilityProblem({})).toBeUndefined();
  });

  it('refuses a bracket strategy while a part it needs is unbuilt, naming the parts', () => {
    const msg = bracketCapabilityProblem({ bracket: bracketProfile('scale_out_trail') });
    expect(msg).toMatch(/isn't finished yet/);
    expect(msg).toMatch(/the profit-take, the trailing stop/);
    expect(msg).toMatch(/so none was run/);
    expect(msg).not.toMatch(/pinned costs/); // built in 3a-1
  });

  it('asks only for the parts the profile needs', () => {
    expect(bracketPartsNeeded({ bracket: bracketProfile('frozen_stop') })).toEqual([
      'costs',
      'ledger',
      'entry',
      'protection',
      'scheduledExit',
    ]);
    const frozenOnly = { ...allBuilt, profitTake: false, trail: false };
    expect(
      bracketCapabilityProblem({ bracket: bracketProfile('frozen_stop') }, frozenOnly),
    ).toBeUndefined();
    expect(
      bracketCapabilityProblem({ bracket: bracketProfile('scale_out_trail') }, frozenOnly),
    ).toMatch(/Still being built \(Phase 3a\): the profit-take, the trailing stop\./);
    expect(
      bracketCapabilityProblem({ bracket: bracketProfile('scale_out_trail') }, allBuilt),
    ).toBeUndefined();
  });
});
