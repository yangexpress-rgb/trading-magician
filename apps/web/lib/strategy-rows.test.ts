import { describe, expect, it } from 'vitest';
import { withStoppedStrategies } from './strategy-rows';

const run = (id: string, strategyId: string | null, status = 'stopped') => ({
  id,
  strategyId,
  status,
});

describe('Execution › Strategies with stopped strategies (N617)', () => {
  it('adds each strategy with no active run once, from its latest stopped run', () => {
    const active = [run('r1', 's1', 'running')];
    const stopped = [run('r9', 's2'), run('r8', 's1'), run('r7', 's2'), run('r6', 's3')];
    expect(withStoppedStrategies(active, stopped)?.map((r) => r.id)).toEqual(['r1', 'r9', 'r6']);
  });

  it('waits for the active runs, and shows them alone until the stopped ones load', () => {
    expect(withStoppedStrategies(undefined, [run('r9', 's2')])).toBeUndefined();
    expect(withStoppedStrategies([run('r1', 's1', 'paused')], undefined)?.map((r) => r.id)).toEqual(
      ['r1'],
    );
  });
});
