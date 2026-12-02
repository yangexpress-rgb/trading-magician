import { expect, it } from 'vitest';

// Deliberately failing (brief v0.1 §4 check 4): proves the gate blocks a
// merge when a unit test fails. Removed in the next commit.
it('fails on purpose to prove the CI gate blocks', () => {
  expect(1 + 1).toBe(3);
});
