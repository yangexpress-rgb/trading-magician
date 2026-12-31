import { defineConfig } from 'vitest/config';

// Integration test files each create a database, and @tm/db's test harness
// migrates them one at a time behind a lock, so a file's beforeAll can wait
// behind several others in CI (the same reason as packages/db's config). The
// default 10 s hook timeout is too short for that. Tests get 20 s for the reason
// packages/db's config gives; the long lifecycle groups set 30 s on their own describe.
// slowTestThreshold: a test over 2.5 s is flagged in the log, so a lifecycle test
// creeping toward its timeout shows up before it fails (CI run 46298984112).
export default defineConfig({
  test: { hookTimeout: 60_000, testTimeout: 20_000, slowTestThreshold: 2_500 },
});
