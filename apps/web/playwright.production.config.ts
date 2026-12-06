import base from './playwright.config';

/**
 * The production profile's acceptance run (N636, ADR 0170): the same web and
 * worker as the end-to-end suite, started with DEPLOY_PROFILE=production and
 * no Research database. Run with:
 *
 *   pnpm --filter @tm/web exec playwright test -c playwright.production.config.ts
 *
 * TM_SHOTS=<dir> saves the screenshots the acceptance report uses.
 */
const servers = Array.isArray(base.webServer) ? base.webServer : [];
export default {
  ...base,
  testIgnore: [],
  testMatch: /production-profile\.spec\.ts$/,
  projects: (base.projects ?? [])
    .filter((p) => p.name === 'chromium')
    .map((p) => ({
      ...p,
      testIgnore: [],
      testMatch: /production-profile\.spec\.ts$/,
    })),
  // The main web server and the worker, both in the production profile; no invite-only server.
  webServer: [servers[0], servers[2]].flatMap((s) =>
    s ? [{ ...s, env: { ...s.env, DEPLOY_PROFILE: 'production' } }] : [],
  ),
};
