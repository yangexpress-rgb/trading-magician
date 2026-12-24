import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The code commit the companion runs (N817): recorded as a Studio back test's ran_commit and
 * sent with each hello, so Settings can show it. TM_COMPANION_COMMIT names it; otherwise the
 * repository copy the companion runs from is asked. Null when neither says.
 */
export const COMMIT_ENV = 'TM_COMPANION_COMMIT';

const SHA = /^[0-9a-f]{7,64}$/;

export function companionCommit(
  env: NodeJS.ProcessEnv = process.env,
  git: (cwd: string) => string = (cwd) =>
    execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }),
  cwd: string = dirname(fileURLToPath(import.meta.url)),
): string | null {
  const named = env[COMMIT_ENV]?.trim().toLowerCase();
  if (named) return SHA.test(named) ? named : null;
  try {
    const sha = git(cwd).trim().toLowerCase();
    return SHA.test(sha) ? sha : null;
  } catch {
    return null;
  }
}
