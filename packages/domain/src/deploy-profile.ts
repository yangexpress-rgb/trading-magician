/**
 * The deployment profile (N636, ADR 0170 A2, A3). `full` (the default) is
 * every install that is not production: the local install, staging, tests.
 * `production` is the live-trading shape: Core only, no research database,
 * no research loops, no companion, research surfaces hidden. Research there
 * is absent, not merely unused, so the profile refuses to start when a
 * Research database or the companion mode is configured.
 */
export const DEPLOY_PROFILES = ['full', 'production'] as const;
export type DeployProfile = (typeof DEPLOY_PROFILES)[number];

type Env = Record<string, string | undefined>;

const processEnv = (): Env => (globalThis as { process?: { env?: Env } }).process?.env ?? {};

/** The server's profile: only the exact value "production" selects production. */
export function deployProfile(env: Env = processEnv()): DeployProfile {
  return env.DEPLOY_PROFILE === 'production' ? 'production' : 'full';
}

export function isProductionProfile(env: Env = processEnv()): boolean {
  return deployProfile(env) === 'production';
}

/** Variables that would attach research to production; any one set stops start-up. */
export const PRODUCTION_FORBIDDEN_ENV = [
  'RESEARCH_DATABASE_URL',
  'RESEARCH_DATABASE_APP_URL',
  'RESEARCH_DATABASE_WORKER_URL',
  'RESEARCH_MODE',
] as const;

/** The forbidden variables set (non-blank) under the production profile; empty otherwise. */
export function productionProfileViolations(env: Env = processEnv()): string[] {
  if (!isProductionProfile(env)) return [];
  return PRODUCTION_FORBIDDEN_ENV.filter((k) => (env[k] ?? '').trim() !== '');
}

export class ProductionProfileError extends Error {
  constructor(readonly variables: readonly string[]) {
    super(
      `DEPLOY_PROFILE=production is Core only (ADR 0170 A2): unset ${variables.join(', ')}. ` +
        'Production has no Research database and no companion.',
    );
    this.name = 'ProductionProfileError';
  }
}

/** Throws when the production profile is configured with research attached. */
export function assertProductionProfile(env: Env = processEnv()): void {
  const bad = productionProfileViolations(env);
  if (bad.length > 0) throw new ProductionProfileError(bad);
}

/**
 * Pages and API paths of the research surfaces (A3): hidden and answered
 * with 404 under the production profile. Back tests are research: they run
 * on the local install, and their evidence travels in the promotion note.
 */
const RESEARCH_PREFIXES = [
  '/research',
  '/settings/research-storage',
  '/api/companion',
  '/api/v1/research',
  '/api/v1/backtests',
  '/api/v1/screen-snapshots',
] as const;
const STRATEGY_BACKTESTS = /^\/api\/v1\/strategies\/[^/]+\/backtests(\/|$)/;

export function isResearchPath(pathname: string): boolean {
  return (
    RESEARCH_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`)) ||
    STRATEGY_BACKTESTS.test(pathname)
  );
}

/** Shown when a research action is asked of a production server. */
export const RESEARCH_ABSENT_TEXT =
  'This is the production server: research and back tests run on the local install.';
