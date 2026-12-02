import { expect, it } from 'vitest';

// Deliberately failing (CI speed-up brief v0.1 §4 check 4): proves a red unit
// test blocks the merge through the gate. This PR is closed, never merged.
it('fails on purpose to prove the CI gate blocks', () => {
  expect(1 + 1).toBe(3);
});
