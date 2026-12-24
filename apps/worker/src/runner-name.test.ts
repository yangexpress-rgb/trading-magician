import { describe, expect, it } from 'vitest';
import { backtestRunner } from './runner-name';

describe('backtestRunner (N812)', () => {
  it('uses RUNNER_NAME and the build commit', () => {
    expect(
      backtestRunner({
        RUNNER_NAME: 'Railway staging worker',
        RAILWAY_SERVICE_NAME: 'worker',
        RAILWAY_GIT_COMMIT_SHA: 'abc1234def',
      }),
    ).toEqual({ name: 'Railway staging worker', commit: 'abc1234def', named: true });
  });

  it("falls back to Railway's names, flagged as not named", () => {
    expect(
      backtestRunner({ RAILWAY_SERVICE_NAME: 'worker', RAILWAY_ENVIRONMENT_NAME: 'staging' }),
    ).toEqual({ name: 'Railway worker (staging)', commit: null, named: false });
  });

  it('never uses the hostname', () => {
    expect(backtestRunner({ RAILWAY_GIT_COMMIT_SHA: ' ' })).toEqual({
      name: 'Unnamed worker',
      commit: null,
      named: false,
    });
  });
});
