import { expect, test } from '@playwright/test';

// Deliberately failing (CI speed-up brief v0.1 §4 check 3): proves the merged
// e2e report is uploaded when a shard fails. Removed in the next commit.
test('fails on purpose to prove the merged e2e report', () => {
  expect(1 + 1).toBe(3);
});
