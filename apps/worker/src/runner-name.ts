import type { BacktestRunner } from '@tm/db';

/**
 * N812: who this worker is on the back tests it runs. RUNNER_NAME names it; without it the
 * worker names itself from Railway's service and environment, else "Unnamed worker", and says
 * so (`named: false`) so the start-up log can warn. The hostname is never used: in Docker it is
 * a container id, and on Railway it changes with each deploy. The commit is the one Railway
 * (or the local install's TM_COMMIT) built the image from.
 */
export function backtestRunner(env: {
  RUNNER_NAME?: string | undefined;
  RAILWAY_SERVICE_NAME?: string | undefined;
  RAILWAY_ENVIRONMENT_NAME?: string | undefined;
  RAILWAY_GIT_COMMIT_SHA?: string | undefined;
}): BacktestRunner & { named: boolean } {
  const commit = env.RAILWAY_GIT_COMMIT_SHA?.trim() || null;
  if (env.RUNNER_NAME) return { name: env.RUNNER_NAME, commit, named: true };
  const fallback = env.RAILWAY_SERVICE_NAME
    ? `Railway ${env.RAILWAY_SERVICE_NAME}${env.RAILWAY_ENVIRONMENT_NAME ? ` (${env.RAILWAY_ENVIRONMENT_NAME})` : ''}`
    : 'Unnamed worker';
  return { name: fallback.slice(0, 100), commit, named: false };
}
