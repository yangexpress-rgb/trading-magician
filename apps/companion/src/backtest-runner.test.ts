import { describe, expect, it, vi } from 'vitest';
import { CompanionApiError } from './api';
import type { ExecOutcome, StudioProgress } from './backtest-exec';
import { StudioBacktests, type StudioBacktestsOptions } from './backtest-runner';
import type { OpenBarStore } from './backtest-store';

/**
 * N817: the companion's back-test job, with stand-ins for the cloud, the store and the run.
 * One at a time, never in or near an outlook window, results and failures pushed back.
 */

const ny = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00-05:00`);
/** A Tuesday afternoon, clear of every window. */
const CLEAR = ny('2026-12-22', '11:00');

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function harness(over: Partial<StudioBacktestsOptions> = {}) {
  let now = CLEAR;
  const run = deferred<ExecOutcome>();
  const signals: AbortSignal[] = [];
  const progress: ((p: StudioProgress) => void)[] = [];
  const client = {
    backtestHeartbeat: vi.fn(async () => ({ cancelRequested: false, leaseSeconds: 300 })),
    backtestComplete: vi.fn(async () => ({ status: 'completed' })),
    backtestFail: vi.fn(async () => ({ status: 'failed' })),
    backtestRelease: vi.fn(async () => ({ status: 'queued' })),
    backtestCanceled: vi.fn(async () => ({ status: 'canceled' })),
  };
  let n = 0;
  const cloud = {
    ask: vi.fn(async (_kind: string, _request: unknown) => {
      n += 1;
      return { run: { runId: `run-${n}`, leaseSeconds: 300, package: '{"pkg":1}' }, skipped: [] };
    }),
  };
  const closed = vi.fn(async () => undefined);
  const openStore: OpenBarStore = async () => ({
    bars: { getBars: async () => ({}) as never },
    version: async () => ({ version: '12', dataThrough: '2026-12-21' }),
    close: closed,
  });
  const execute = vi.fn(
    (_text: string, hooks: { onProgress: (p: StudioProgress) => void; signal: AbortSignal }) => {
      signals.push(hooks.signal);
      progress.push(hooks.onProgress);
      return run.promise;
    },
  );
  const runner = new StudioBacktests({
    client: client as unknown as StudioBacktestsOptions['client'],
    cloud: cloud as unknown as StudioBacktestsOptions['cloud'],
    openStore,
    execute,
    engineCommit: () => '41fcca70deadbeef',
    commit: '41fcca70deadbeef',
    now: () => now,
    every: () => () => undefined,
    ...over,
  });
  return {
    runner,
    client,
    cloud,
    execute,
    run,
    signals,
    progress,
    closed,
    setNow: (d: Date) => {
      now = d;
    },
  };
}

describe('back tests on the Mac Studio (N817)', () => {
  it('claims nothing without a market store', async () => {
    const h = harness({ openStore: undefined });
    expect(await h.runner.pass()).toEqual({
      skipped: 'no market store is set up on this computer',
    });
    expect(h.cloud.ask).not.toHaveBeenCalled();
  });

  it('claims nothing in or near an outlook window, half days included', async () => {
    const h = harness();
    for (const at of [
      ny('2026-12-22', '08:25'),
      ny('2026-12-22', '16:00'),
      ny('2026-12-24', '12:30'),
    ]) {
      h.setNow(at);
      expect(await h.runner.pass()).toMatchObject({ waiting: expect.any(String) });
    }
    expect(h.cloud.ask).not.toHaveBeenCalled();
    // A half day's 15:30 is clear, and so is every evening.
    h.setNow(ny('2026-12-24', '15:30'));
    expect(await h.runner.pass()).toEqual({ claimed: 'run-1' });
  });

  it('asks with its commit and store version, and runs one back test at a time', async () => {
    const h = harness();
    expect(await h.runner.pass()).toEqual({ claimed: 'run-1' });
    expect(h.cloud.ask).toHaveBeenCalledWith('backtest_claim', {
      commit: '41fcca70deadbeef',
      store: { version: '12', dataThrough: '2026-12-21' },
    });
    expect(h.closed).toHaveBeenCalled();
    expect(await h.runner.pass()).toEqual({ running: 'run-1' });
    expect(h.cloud.ask).toHaveBeenCalledTimes(1);
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.execute.mock.calls[0]?.[0]).toBe('{"pkg":1}');
    h.run.resolve({
      ok: true,
      result: '{"r":1}',
      store: { version: '12', dataThrough: '2026-12-21' },
    });
    await h.runner.settle();
    expect(h.runner.running).toBeUndefined();
    expect(await h.runner.pass()).toEqual({ claimed: 'run-2' });
  });

  it('names the engine commit as it is at each claim, and its own beside it (N836)', async () => {
    let checkout = '450bceb6c81cfd0e';
    const h = harness({ engineCommit: () => checkout, commit: '450bceb6c81cfd0e' });
    await h.runner.pass();
    expect(h.cloud.ask).toHaveBeenLastCalledWith('backtest_claim', {
      commit: '450bceb6c81cfd0e',
      store: expect.anything(),
    });
    h.run.resolve({ ok: false, message: 'x' });
    await h.runner.settle();
    // The checkout moves while the companion keeps running.
    checkout = 'ed4f55e92c0eca27';
    await h.runner.pass();
    expect(h.cloud.ask).toHaveBeenLastCalledWith('backtest_claim', {
      commit: 'ed4f55e92c0eca27',
      runnerCommit: '450bceb6c81cfd0e',
      store: expect.anything(),
    });
  });

  it('renews the lease with the progress, and pushes the result', async () => {
    const h = harness();
    await h.runner.pass();
    h.progress[0]?.({ stage: 'simulating', done: 40, total: 100 });
    await h.runner.tick();
    expect(h.client.backtestHeartbeat).toHaveBeenLastCalledWith('run-1', {
      stage: 'simulating',
      done: 40,
      total: 100,
    });
    h.run.resolve({ ok: true, result: '{"r":1}', store: { version: '12', dataThrough: null } });
    await h.runner.settle();
    expect(h.client.backtestHeartbeat).toHaveBeenLastCalledWith('run-1', {
      stage: 'saving',
      done: 40,
      total: 100,
    });
    expect(h.client.backtestComplete).toHaveBeenCalledWith('run-1', '{"r":1}', {
      version: '12',
      dataThrough: null,
    });
    expect(h.client.backtestFail).not.toHaveBeenCalled();
    expect(h.runner.last).toEqual({ runId: 'run-1', outcome: 'completed' });
  });

  it('pushes a failure with its words', async () => {
    const h = harness();
    await h.runner.pass();
    h.run.resolve({ ok: false, message: 'Not in the market store: DEMO-A' });
    await h.runner.settle();
    expect(h.client.backtestFail).toHaveBeenCalledWith('run-1', 'Not in the market store: DEMO-A');
    expect(h.client.backtestComplete).not.toHaveBeenCalled();
  });

  it('stops a run when a window opens and hands it back to the queue', async () => {
    const h = harness();
    h.setNow(ny('2026-12-22', '15:00'));
    // 15:00 is within 20 minutes of the 15:20 window: nothing is claimed.
    expect(await h.runner.pass()).toMatchObject({ waiting: expect.any(String) });
    h.setNow(ny('2026-12-22', '14:30'));
    await h.runner.pass();
    h.setNow(ny('2026-12-22', '15:19'));
    await h.runner.tick();
    expect(h.client.backtestRelease).not.toHaveBeenCalled();
    h.setNow(ny('2026-12-22', '15:20'));
    await h.runner.tick();
    expect(h.signals[0]?.aborted).toBe(true);
    expect(h.client.backtestRelease).toHaveBeenCalledWith('run-1', 'outlook_window');
    h.run.resolve({ ok: false, message: 'The back test was stopped' });
    await h.runner.settle();
    expect(h.client.backtestFail).not.toHaveBeenCalled();
    expect(h.client.backtestComplete).not.toHaveBeenCalled();
    expect(h.runner.last).toEqual({ runId: 'run-1', outcome: 'window' });
  });

  it('hands back a run whose answer arrived when a window was near', async () => {
    const h = harness();
    h.cloud.ask.mockImplementationOnce(async () => {
      h.setNow(ny('2026-12-22', '08:30'));
      return { run: { runId: 'late', leaseSeconds: 300, package: '{}' }, skipped: [] };
    });
    h.setNow(ny('2026-12-22', '08:10'));
    expect(await h.runner.pass()).toMatchObject({ handedBack: 'late' });
    expect(h.client.backtestRelease).toHaveBeenCalledWith('late', 'outlook_window');
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('stops on a cancel and on a lost lease', async () => {
    const h = harness();
    await h.runner.pass();
    h.client.backtestHeartbeat.mockResolvedValueOnce({ cancelRequested: true, leaseSeconds: 300 });
    await h.runner.tick();
    expect(h.signals[0]?.aborted).toBe(true);
    expect(h.client.backtestCanceled).toHaveBeenCalledWith('run-1');
    h.run.resolve({ ok: false, message: 'The back test was stopped' });
    await h.runner.settle();
    expect(h.client.backtestFail).not.toHaveBeenCalled();

    const lost = harness();
    await lost.runner.pass();
    lost.client.backtestHeartbeat.mockRejectedValueOnce(
      new CompanionApiError(409, 'lease_lost', 'gone'),
    );
    await lost.runner.tick();
    expect(lost.signals[0]?.aborted).toBe(true);
    expect(lost.client.backtestRelease).not.toHaveBeenCalled();
    lost.run.resolve({ ok: true, result: '{}', store: { version: '1', dataThrough: null } });
    await lost.runner.settle();
    expect(lost.client.backtestComplete).not.toHaveBeenCalled();
  });

  it('hands a running back test back when the companion stops', async () => {
    const h = harness();
    await h.runner.pass();
    const stopping = h.runner.shutdown();
    h.run.resolve({ ok: false, message: 'The back test was stopped' });
    await stopping;
    expect(h.client.backtestRelease).toHaveBeenCalledWith('run-1', 'stopping');
  });

  it('a heartbeat that fails for another reason keeps the run going', async () => {
    const h = harness();
    await h.runner.pass();
    h.client.backtestHeartbeat.mockRejectedValueOnce(new CompanionApiError(0, 'offline', 'down'));
    await h.runner.tick();
    expect(h.signals[0]?.aborted).toBe(false);
  });
});
