import { parseDefinition } from '@tm/domain';
import {
  S00172_HASH,
  S00172_STORED,
  S00188_HASH,
  S00188_STORED,
} from '@tm/domain/iv-gate-fixtures';
import { describe, expect, it } from 'vitest';
import { definitionHash } from './strategies';

/** IV gate range brief v0.1 §6 R1, C4 (N716): saved gates load unchanged. */
describe('IV gate range: stored strategies (N716)', () => {
  it('R1: S00188-ED parses with its floor as lower bound 30 and the hash staging stored', () => {
    const def = parseDefinition(S00188_STORED);
    expect(def.process?.blocks[0]?.ivGate).toEqual({ minPercentile: 30 });
    expect(definitionHash(def)).toBe(S00188_HASH);
  });

  it('C4: S00172-ED, with no gate, parses with no gate and its hash unchanged', () => {
    const def = parseDefinition(S00172_STORED);
    expect(def.process?.blocks[0]?.ivGate).toBeUndefined();
    expect(definitionHash(def)).toBe(S00172_HASH);
  });
});
