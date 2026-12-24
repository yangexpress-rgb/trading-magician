import { defineConfig } from 'vitest/config';

// The integration tests use a real Postgres 18 (TEST_DATABASE_URL), each in its own database.
export default defineConfig({
  test: { hookTimeout: 60_000, testTimeout: 60_000 },
});
