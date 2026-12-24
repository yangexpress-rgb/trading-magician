import { describe, expect, it } from 'vitest';
import { companionCommit, runnerCommit } from './commit';

/** N820 on the fallback build: which variable and which checkout names which commit. */
describe('engine and runner commits', () => {
  const ENGINE = '9d62b6e42f7f65299f310a13d5891c4c55000ba7';
  const RUNNER = '2a827e73b4770bb07b832e019673b97a800e8c48';
  // Each folder's checkout, as git would answer there.
  const git = (cwd: string) => {
    if (cwd === '/store/apps/companion/src') return `${ENGINE}\n`;
    if (cwd === '/companion/apps/companion/src') return `${RUNNER}\n`;
    throw new Error('not a git checkout');
  };

  it('asks each checkout when no variable is set', () => {
    expect(companionCommit({}, git, '/store/apps/companion/src')).toBe(ENGINE);
    expect(runnerCommit({}, git, '/companion/apps/companion/src')).toBe(RUNNER);
  });

  it('TM_COMPANION_COMMIT names the engine only; TM_COMPANION_RUNNER_COMMIT the runner only', () => {
    const env = { TM_COMPANION_COMMIT: 'AAAAAAA1', TM_COMPANION_RUNNER_COMMIT: 'bbbbbbb2' };
    expect(companionCommit(env, git, '/store/apps/companion/src')).toBe('aaaaaaa1');
    expect(runnerCommit(env, git, '/companion/apps/companion/src')).toBe('bbbbbbb2');
    // The engine's variable never reaches the runner, nor the other way round.
    expect(
      runnerCommit({ TM_COMPANION_COMMIT: 'aaaaaaa1' }, git, '/companion/apps/companion/src'),
    ).toBe(RUNNER);
    expect(
      companionCommit({ TM_COMPANION_RUNNER_COMMIT: 'bbbbbbb2' }, git, '/store/apps/companion/src'),
    ).toBe(ENGINE);
  });

  it('is null when nothing says, or what is named is not a commit', () => {
    expect(runnerCommit({}, git, '/elsewhere')).toBeNull();
    expect(
      runnerCommit({ TM_COMPANION_RUNNER_COMMIT: 'main' }, git, '/companion/apps/companion/src'),
    ).toBeNull();
  });

  it("reads this companion's own checkout by default", () => {
    const own = runnerCommit({}, (cwd) => (cwd.endsWith('/apps/companion/src') ? RUNNER : ''));
    expect(own).toBe(RUNNER);
  });
});
