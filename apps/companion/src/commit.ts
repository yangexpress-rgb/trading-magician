import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The code commit of the copy the companion runs from (N817): read when it starts, for its hello
 * and so Settings can show it, and again at each back test's claim (N836), because each back test
 * runs in a new process from the files as they are then: that is its ran_commit. TM_COMPANION_COMMIT names it; otherwise the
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
