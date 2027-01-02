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
    const msg = bracketCapabilityProblem(
      { bracket: bracketProfile('scale_out_trail') },
      { ...allBuilt, features: false },
    );
    expect(msg).toMatch(/isn't finished yet/);
    expect(msg).toMatch(/Still being built: the hourly frozen stop and trailing level/);
    expect(msg).toMatch(/so none was run/);
    expect(msg).not.toMatch(/pinned costs|the profit-take/); // built in 3a
  });

  it('has every part built since 3a-5', () => {
    expect(Object.values(BRACKET_PARTS_BUILT).every(Boolean)).toBe(true);
    expect(
      bracketCapabilityProblem({ bracket: bracketProfile('scale_out_trail') }),
    ).toBeUndefined();
  });

  it('asks only for the parts the profile needs', () => {
    expect(bracketPartsNeeded({ bracket: bracketProfile('frozen_stop') })).toEqual([
      'costs',
      'ledger',
      'entry',
      'protection',
      'scheduledExit',
      'features',
    ]);
    const frozenOnly = { ...allBuilt, profitTake: false, trail: false };
    expect(
      bracketCapabilityProblem({ bracket: bracketProfile('frozen_stop') }, frozenOnly),
    ).toBeUndefined();
    expect(
      bracketCapabilityProblem({ bracket: bracketProfile('scale_out_trail') }, frozenOnly),
    ).toMatch(/Still being built: the profit-take, the trailing stop\./);
    expect(
      bracketCapabilityProblem({ bracket: bracketProfile('scale_out_trail') }, allBuilt),
    ).toBeUndefined();
  });
});
