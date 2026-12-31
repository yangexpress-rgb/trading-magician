import { defineConfig } from 'vitest/config';

// Integration test files each create a database, and test/harness.ts migrates
// them one at a time behind a lock, so a file's beforeAll can wait behind
// several others in CI. The default 10 s hook timeout is too short for that.
// The files share one Postgres with each other and with the worker's, and on a slow
// CI machine it can stand still for seconds: tests that take 0.3 to 4.4 s ran past the 5 s
// default (CI runs 52951506148 and 52990283283). slowTestThreshold keeps a test
// that is really getting slower in sight.
export default defineConfig({
  test: { hookTimeout: 60_000, testTimeout: 20_000, slowTestThreshold: 2_500 },
});
