import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The two commits a Studio back test records on this build (N817, N820). This companion
 * (41fcca70 plus the runner) does not run its own back-test engine: each run is forked into
 * main's backtest-child.ts in the market store's checkout. So:
 *
 * - the ENGINE's commit, `companionCommit(env, git, <child script's folder>)`, is sent as
 *   `commit` and recorded as ran_commit, which parity compares. TM_COMPANION_COMMIT, when set,
 *   names it (as on main, where that variable names the commit recorded as ran_commit);
 *   otherwise the child script's checkout is asked.
 * - the RUNNER's commit, `runnerCommit()`, is this companion's own checkout: sent as
 *   `runnerCommit` and recorded as runner_commit (N820). TM_COMPANION_RUNNER_COMMIT, when set,
 *   names it; otherwise this checkout is asked. TM_COMPANION_COMMIT never names the runner.
 *
 * Each is null when nothing says, or when what is named is not a commit.
 */
export const COMMIT_ENV = 'TM_COMPANION_COMMIT';
/** N820: names this companion's own commit (the runner), never the engine's. */
export const RUNNER_COMMIT_ENV = 'TM_COMPANION_RUNNER_COMMIT';

const SHA = /^[0-9a-f]{7,64}$/;

type Git = (cwd: string) => string;

const gitHead: Git = (cwd) =>
  execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd,
    encoding: 'utf8',
    timeout: 5_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });

/** This file's folder: inside this companion's own checkout. */
const ownFolder = () => dirname(fileURLToPath(import.meta.url));

function resolveCommit(
  variable: string,
  env: NodeJS.ProcessEnv,
  git: Git,
  cwd: string,
): string | null {
  const named = env[variable]?.trim().toLowerCase();
  if (named) return SHA.test(named) ? named : null;
  try {
    const sha = git(cwd).trim().toLowerCase();
    return SHA.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * The engine's commit: TM_COMPANION_COMMIT, else the checkout that `cwd` is in (on this build,
 * pass the child script's folder in the market store's checkout).
 */
export function companionCommit(
  env: NodeJS.ProcessEnv = process.env,
  git: Git = gitHead,
  cwd: string = ownFolder(),
): string | null {
  return resolveCommit(COMMIT_ENV, env, git, cwd);
}

/** N820: this companion's own commit (the runner): TM_COMPANION_RUNNER_COMMIT, else its checkout. */
export function runnerCommit(
  env: NodeJS.ProcessEnv = process.env,
  git: Git = gitHead,
  cwd: string = ownFolder(),
): string | null {
  return resolveCommit(RUNNER_COMMIT_ENV, env, git, cwd);
}
