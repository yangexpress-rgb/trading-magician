import {
  DEFAULT_BACKTEST_INPUTS,
  encodeWorkPackage,
  WORK_PACKAGE_VERSION,
  type SeriesPlan,
} from '@tm/backtest';
import { createDefinition, sequentialIds } from '@tm/domain';
import { describe, expect, it, vi } from 'vitest';
import { CompanionApiError } from './api';
import type { ExecOutcome, StudioProgress } from './backtest-exec';
import { backtestSlots, StudioBacktests, type StudioBacktestsOptions } from './backtest-runner';
import type { OpenBarStore } from './backtest-store';

/**
 * N817: the companion's back-test job, with stand-ins for the cloud, the store and the run.
 * Side by side up to the slots (N868), never in or near an outlook window, results and failures pushed back.
 */

const ny = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00-05:00`);
/** A Tuesday afternoon, clear of every window. */
const CLEAR = ny('2026-12-22', '11:00');

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** `waiting` runs are in the queue; a run that ends makes the runner ask again at once (N868). */
function harness(over: Partial<StudioBacktestsOptions> = {}, waiting = 1) {
  let now = CLEAR;
  const run = deferred<ExecOutcome>();
  const signals: AbortSignal[] = [];
  const progress: ((p: StudioProgress) => void)[] = [];
  const client = {
    backtestHeartbeat: vi.fn(async () => ({ cancelRequested: false, leaseSeconds: 300 })),
    backtestComplete: vi.fn(async () => ({ status: 'completed' })),
    backtestFail: vi.fn(async () => ({ status: 'failed' })),
    backtestRelease: vi.fn(async (_runId: string, _reason: string) => ({ status: 'queued' })),
    backtestCanceled: vi.fn(async () => ({ status: 'canceled' })),
  };
  let n = 0;
  const cloud = {
    ask: vi.fn(async (_kind: string, _request: unknown) => {
      if (n >= waiting) return { run: null, skipped: [] };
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
      ny('2026-12-22', '15:50'),
      ny('2026-12-22', '16:30'),
      ny('2026-12-24', '12:50'),
    ]) {
      h.setNow(at);
      expect(await h.runner.pass()).toMatchObject({ waiting: expect.any(String) });
    }
    expect(h.cloud.ask).not.toHaveBeenCalled();
    // A half day's 15:30 is clear, and so is every evening.
    h.setNow(ny('2026-12-24', '15:30'));
    expect(await h.runner.pass()).toEqual({ claimed: ['run-1'], running: ['run-1'] });
  });

  it('asks for short back tests only near the afternoon runs (N947)', async () => {
    const h = harness({ slots: 1 }, 1);
    h.setNow(ny('2026-12-22', '16:10'));
    expect(await h.runner.pass()).toEqual({
      claimed: ['run-1'],
      running: ['run-1'],
      shortOnly: true,
    });
    expect(h.cloud.ask).toHaveBeenCalledWith('backtest_claim', {
      commit: '41fcca70deadbeef',
      store: { version: '12', dataThrough: '2026-12-21' },
      shortOnly: true,
    });
    h.run.resolve({ ok: false, message: 'x' });
    await h.runner.settle();
    // After 16:51 a claim asks for any run again.
    h.setNow(ny('2026-12-22', '16:51'));
    await h.runner.pass();
    expect(h.cloud.ask).toHaveBeenLastCalledWith('backtest_claim', {
      commit: '41fcca70deadbeef',
      store: { version: '12', dataThrough: '2026-12-21' },
    });
  });

  it('hands back a run asked for any size whose answer came inside the short-only stretch (N947)', async () => {
    const h = harness();
    h.cloud.ask.mockImplementationOnce(async () => {
      h.setNow(ny('2026-12-22', '15:00'));
      return { run: { runId: 'late', leaseSeconds: 300, package: '{}' }, skipped: [] };
    });
    h.setNow(ny('2026-12-22', '14:59'));
    expect(await h.runner.pass()).toMatchObject({ handedBack: 'late' });
    expect(h.client.backtestRelease).toHaveBeenCalledWith('late', 'outlook_window');
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('asks with its commit and store version, and starts the next run when one ends', async () => {
    const h = harness({}, 2);
    expect(await h.runner.pass()).toEqual({ claimed: ['run-1'], running: ['run-1'] });
    expect(h.cloud.ask).toHaveBeenCalledWith('backtest_claim', {
      commit: '41fcca70deadbeef',
      store: { version: '12', dataThrough: '2026-12-21' },
    });
    expect(h.closed).toHaveBeenCalled();
    expect(await h.runner.pass()).toEqual({ running: ['run-1'] });
    expect(h.cloud.ask).toHaveBeenCalledTimes(1);
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.execute.mock.calls[0]?.[0]).toBe('{"pkg":1}');
    h.execute.mockImplementation(() => new Promise(() => undefined));
    h.run.resolve({
      ok: true,
      result: '{"r":1}',
      store: { version: '12', dataThrough: '2026-12-21' },
    });
    // No pass of the job in between: the slot is filled as soon as it is free.
    await vi.waitFor(() => expect(h.runner.running).toEqual(['run-2']));
    expect(h.execute).toHaveBeenCalledTimes(2);
  });

  describe('side by side (N868)', () => {
    /** A cloud with `waiting` runs, and runs that end when told. */
    function side(slots: number, waiting: number) {
      const ends = new Map<string, (o: ExecOutcome) => void>();
      let n = 0;
      let asking = 0;
      const ask = vi.fn(async () => {
        asking += 1;
        expect(asking).toBe(1);
        await Promise.resolve();
        asking -= 1;
        if (n >= waiting) return { run: null, skipped: [] };
        n += 1;
        return { run: { runId: `run-${n}`, leaseSeconds: 300, package: `run-${n}` }, skipped: [] };
      });
      const h = harness({
        slots,
        cloud: { ask } as unknown as StudioBacktestsOptions['cloud'],
        execute: (id, hooks) => {
          h.signals.push(hooks.signal);
          return new Promise((resolve) => ends.set(id, resolve));
        },
      });
      return { ...h, ask, ends };
    }
    const ok = (id: string): ExecOutcome => ({
      ok: true,
      result: id,
      store: { version: '12', dataThrough: null },
    });

    it('fills every slot in one pass, and each run sends its own result', async () => {
      const h = side(3, 4);
      expect(await h.runner.pass()).toEqual({
        claimed: ['run-1', 'run-2', 'run-3'],
        running: ['run-1', 'run-2', 'run-3'],
      });
      expect(h.ask).toHaveBeenCalledTimes(3);
      h.ends.get('run-2')?.(ok('two'));
      await vi.waitFor(() => expect(h.runner.running).toEqual(['run-1', 'run-3', 'run-4']));
      expect(h.client.backtestComplete.mock.calls).toEqual([
        ['run-2', 'two', { version: '12', dataThrough: null }],
      ]);
    });

    it('claims one after the other, even when a pass and a finished run ask together', async () => {
      const h = side(2, 5);
      await h.runner.pass();
      h.ends.get('run-1')?.(ok('one'));
      h.ends.get('run-2')?.(ok('two'));
      await Promise.all([h.runner.pass(), h.runner.pass()]);
      await vi.waitFor(() => expect(h.runner.running).toEqual(['run-3', 'run-4']));
    });

    it('renews each lease, and a cancel stops only its own run', async () => {
      const h = side(2, 2);
      await h.runner.pass();
      h.client.backtestHeartbeat.mockImplementation((async (id: string) => ({
        cancelRequested: id === 'run-2',
        leaseSeconds: 300,
      })) as never);
      await h.runner.tick();
      expect(h.client.backtestHeartbeat).toHaveBeenCalledTimes(2);
      expect(h.signals.map((s) => s.aborted)).toEqual([false, true]);
      expect(h.client.backtestCanceled.mock.calls).toEqual([['run-2']]);
    });

    it('hands every run back when a window opens, and starts none', async () => {
      const h = side(2, 5);
      h.setNow(ny('2026-12-22', '14:30'));
      await h.runner.pass();
      h.setNow(ny('2026-12-22', '15:45'));
      await h.runner.tick();
      expect(h.signals.map((s) => s.aborted)).toEqual([true, true]);
      expect(h.client.backtestRelease.mock.calls).toEqual([
        ['run-1', 'outlook_window'],
        ['run-2', 'outlook_window'],
      ]);
      for (const end of h.ends.values()) end({ ok: false, message: 'The back test was stopped' });
      await h.runner.settle();
      await h.runner.pass();
      expect(h.ask).toHaveBeenCalledTimes(2);
    });

    it('hands back a run claimed while the companion stops', async () => {
      const h = side(2, 5);
      const passing = h.runner.pass();
      await h.runner.shutdown();
      await passing;
      expect(h.runner.running).toEqual([]);
      expect(
        h.client.backtestRelease.mock.calls.every((c) => (c as unknown[])[1] === 'stopping'),
      ).toBe(true);
      const asked = h.ask.mock.calls.length;
      await h.runner.pass();
      expect(h.ask).toHaveBeenCalledTimes(asked);
    });
  });

  it('works the number out from the computer, unless it is set (N868)', () => {
    const gb = 1024 ** 3;
    expect(backtestSlots(undefined, { cores: 18, memoryBytes: 64 * gb })).toBe(6);
    expect(backtestSlots(undefined, { cores: 8, memoryBytes: 16 * gb })).toBe(1);
    expect(backtestSlots(undefined, { cores: 2, memoryBytes: 4 * gb })).toBe(1);
    expect(backtestSlots(undefined, { cores: 64, memoryBytes: 512 * gb })).toBe(6);
    expect(backtestSlots(10, { cores: 8, memoryBytes: 16 * gb })).toBe(10);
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
    await h.runner.pass();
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
    h.setNow(ny('2026-12-22', '15:40'));
    // 15:40 is within 5 minutes of the 15:45 quiet window: nothing is claimed (N947).
    expect(await h.runner.pass()).toMatchObject({ waiting: expect.any(String) });
    h.setNow(ny('2026-12-22', '14:30'));
    await h.runner.pass();
    // A run started before 15:00 goes on through the short-only stretch.
    h.setNow(ny('2026-12-22', '15:44'));
    await h.runner.tick();
    expect(h.client.backtestRelease).not.toHaveBeenCalled();
    h.setNow(ny('2026-12-22', '15:45'));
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

describe('hourly back tests side by side (N1003)', () => {
  /** A package reading `interval` bars for `stocks` stocks over 2023-2024, and SPY daily. */
  const pkg = (
    stocks: number,
    interval: '1h' | '5m' | '1d' = '1h',
    opts: { alsoFiveMinute?: boolean; sealed?: boolean } = {},
  ) => {
    const plan = (instrumentId: string, i: SeriesPlan['spec']['interval']): SeriesPlan => ({
      spec: { instrumentId, interval: i, adjustment: 'split_and_dividend', session: 'regular' },
      bars: 60,
      from: '2022-11-01',
      to: '2024-12-31',
    });
    return encodeWorkPackage({
      version: WORK_PACKAGE_VERSION,
      runId: 'r',
      inputs: { ...DEFAULT_BACKTEST_INPUTS, from: '2023-01-03', to: '2024-12-31' },
      definition: {
        ...createDefinition(sequentialIds('s')),
        ...(opts.sealed ? { research: { family: 'T01', sealedFrom: '2025-01-01' } } : {}),
      },
      instruments: new Map(),
      members: [],
      plans: [
        ...Array.from({ length: stocks }, (_, i) => plan(`s${i}`, interval)),
        ...(opts.alsoFiveMinute
          ? Array.from({ length: stocks }, (_, i) => plan(`s${i}`, '5m'))
          : []),
        plan('spy', '1d'),
      ],
      universeWarnings: [],
      readWarnings: [],
    });
  };
  /** The queue: each entry a package and whether the cloud counts it short (10 stocks or fewer). */
  function queue(runs: { text: string; short: boolean }[]) {
    const h = harness({ slots: 4 }, 0);
    const waiting = runs.map((r, i) => ({ ...r, id: `run-${i + 1}`, marked: false }));
    h.cloud.ask.mockImplementation(async (_kind: string, request: unknown) => {
      const shortOnly = (request as { shortOnly?: boolean }).shortOnly === true;
      // The cloud passes over long runs, and runs marked to wait, when asked for short ones only.
      const next = waiting.find((r) => !shortOnly || (r.short && !r.marked));
      if (!next) return { run: null, skipped: [] };
      waiting.splice(waiting.indexOf(next), 1);
      return { run: { runId: next.id, leaseSeconds: 300, package: next.text }, skipped: [] };
    });
    h.client.backtestRelease.mockImplementation(async (runId: string, reason: string) => {
      const run = runs[Number(runId.split('-')[1]) - 1]!;
      waiting.unshift({ ...run, id: runId, marked: reason === 'hourly_limit' });
      return { status: 'queued' };
    });
    return h;
  }
  const shortOnlyAsks = (h: ReturnType<typeof queue>) =>
    h.cloud.ask.mock.calls.map((c) => (c[1] as { shortOnly?: boolean }).shortOnly === true);

  it('runs two hourly runs at once, of any size, then claims short runs only', async () => {
    const h = queue([
      { text: pkg(500), short: false },
      { text: pkg(1), short: true },
      { text: pkg(500), short: false },
    ]);
    expect(await h.runner.pass()).toEqual({
      claimed: ['run-1', 'run-2'],
      running: ['run-1', 'run-2'],
      hourlyFull: 2,
    });
    expect(shortOnlyAsks(h)).toEqual([false, false, true]);
  });

  it('at the limit, hands back a short hourly run and starts a short daily one', async () => {
    const h = queue([
      { text: pkg(500), short: false },
      { text: pkg(500), short: false },
      { text: pkg(2), short: true },
      { text: pkg(2, '1d'), short: true },
    ]);
    expect(await h.runner.pass()).toEqual({
      claimed: ['run-1', 'run-2', 'run-4'],
      running: ['run-1', 'run-2', 'run-4'],
      hourlyFull: 2,
      hourlyWaiting: 1,
    });
    expect(h.client.backtestRelease).toHaveBeenCalledWith('run-3', 'hourly_limit');
    expect(h.execute).toHaveBeenCalledTimes(3);
  });

  it('does not count runs of finer or daily bars', async () => {
    const h = queue([
      { text: pkg(500, '5m'), short: false },
      { text: pkg(500, '1d'), short: false },
      { text: pkg(500), short: false },
      { text: pkg(500), short: false },
    ]);
    expect(await h.runner.pass()).toMatchObject({
      claimed: ['run-1', 'run-2', 'run-3', 'run-4'],
    });
    expect(shortOnlyAsks(h).every((x) => !x)).toBe(true);
  });

  it('counts a run mixing hourly with 5-minute bars, and a sealed research run on daily bars', async () => {
    const h = queue([
      { text: pkg(500, '1h', { alsoFiveMinute: true }), short: false },
      { text: pkg(500, '1d', { sealed: true }), short: false },
      { text: pkg(2, '5m', { sealed: true }), short: true },
      { text: pkg(500), short: false },
    ]);
    expect(await h.runner.pass()).toEqual({
      claimed: ['run-1', 'run-2'],
      running: ['run-1', 'run-2'],
      hourlyFull: 2,
      hourlyWaiting: 1,
    });
    expect(h.client.backtestRelease).toHaveBeenCalledWith('run-3', 'hourly_limit');
    expect(shortOnlyAsks(h)).toEqual([false, false, true, true]);
  });

  it('claims a long run again once an hourly run ends', async () => {
    const h = queue([
      { text: pkg(500), short: false },
      { text: pkg(500), short: false },
      { text: pkg(500), short: false },
    ]);
    await h.runner.pass();
    h.run.resolve({ ok: false, message: 'stop' });
    await h.runner.settle();
    const before = h.cloud.ask.mock.calls.length;
    await h.runner.pass();
    expect(shortOnlyAsks(h).slice(before)[0]).toBe(false);
  });
});
