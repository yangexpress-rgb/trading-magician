import { Worker } from 'node:worker_threads';

/**
 * N774 (spec Dec 18 Q4): a running back test beats at least every 30 seconds on
 * a lease of 3 minutes, so a run whose worker died is taken back within 3–4
 * minutes and tried once more, then fails. The beat runs on its own thread
 * (`backtest-heartbeat-thread.ts`), because the simulation holds the main
 * thread for as long as it runs; before N774 the run took a 10-minute lease
 * instead, and a simulation longer than that lost its run to another worker
 * (S00417, Dec 15: abandoned after three 10-minute leases).
 */
export const BACKTEST_HEARTBEAT = {
  everyMs: 30_000,
  leaseSeconds: 180,
  /** A run whose counter has not moved this long stops beating, and its lease lapses. */
  stallMs: 10 * 60_000,
  /** One try, then one retry. */
  maxAttempts: 2,
} as const;

export const STAGES = ['loading', 'simulating', 'saving'] as const;
export type HeartbeatStage = (typeof STAGES)[number];

/** Int32 slots of the buffer the two threads share. */
export const SLOT = { tick: 0, done: 1, total: 2, stage: 3, stopped: 4 } as const;

export interface HeartbeatSettings {
  databaseUrl: string;
  runId: string;
  userId: string;
  workerId: string;
  leaseSeconds: number;
  everyMs: number;
  stallMs: number;
  shared: SharedArrayBuffer;
}

export interface Heartbeat {
  /** True when a thread beats: the simulation then needs no long lease of its own. */
  readonly active: boolean;
  stage(stage: HeartbeatStage): void;
  /** Each simulated bar: cheap, synchronous. */
  progress(done: number, total: number): void;
  /** Set when a beat found a cancel request or the lease gone. */
  readonly cancelRequested: boolean;
  readonly lost: boolean;
  stop(): Promise<void>;
}

const NONE: Heartbeat = {
  active: false,
  stage: () => undefined,
  progress: () => undefined,
  cancelRequested: false,
  lost: false,
  stop: async () => undefined,
};

/**
 * Starts the run's heartbeat thread. Without a database address (tests that
 * don't ask for one) it does nothing, and the worker keeps its own renewals.
 */
export function startHeartbeat(
  options: Omit<HeartbeatSettings, 'shared' | 'leaseSeconds' | 'everyMs' | 'stallMs'> &
    Partial<Pick<HeartbeatSettings, 'leaseSeconds' | 'everyMs' | 'stallMs'>> & {
      onEvent?: (event: { type: string; message?: string }) => void;
    },
): Heartbeat {
  if (!options.databaseUrl) return NONE;
  const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 5);
  const slots = new Int32Array(shared);
  const settings: HeartbeatSettings = {
    databaseUrl: options.databaseUrl,
    runId: options.runId,
    userId: options.userId,
    workerId: options.workerId,
    leaseSeconds: options.leaseSeconds ?? BACKTEST_HEARTBEAT.leaseSeconds,
    everyMs: options.everyMs ?? BACKTEST_HEARTBEAT.everyMs,
    stallMs: options.stallMs ?? BACKTEST_HEARTBEAT.stallMs,
    shared,
  };
  const thread = new Worker(new URL('./backtest-heartbeat-thread.ts', import.meta.url), {
    workerData: settings,
    // The worker runs TypeScript through tsx (`pnpm --filter @tm/worker start`); so does this thread.
    execArgv: ['--import', import.meta.resolve('tsx')],
  });
  let cancelRequested = false;
  let lost = false;
  const closed = new Promise<void>((resolve) => {
    thread.on('exit', () => resolve());
  });
  thread.on('message', (m: { type: string; cancelRequested?: boolean; message?: string }) => {
    if (m.type === 'beat' && m.cancelRequested) cancelRequested = true;
    if (m.type === 'lost') lost = true;
    options.onEvent?.(m);
  });
  thread.on('error', (error) => options.onEvent?.({ type: 'error', message: error.message }));
  // While the main thread awaits (bars loading, saving) its timer shows it is alive.
  const alive = setInterval(() => Atomics.add(slots, SLOT.tick, 1), settings.everyMs / 3);
  alive.unref();
  return {
    active: true,
    stage: (stage) => {
      Atomics.store(slots, SLOT.stage, STAGES.indexOf(stage));
      Atomics.add(slots, SLOT.tick, 1);
    },
    progress: (done, total) => {
      slots[SLOT.done] = done;
      slots[SLOT.total] = total;
      Atomics.add(slots, SLOT.tick, 1);
    },
    get cancelRequested() {
      return cancelRequested;
    },
    get lost() {
      return lost;
    },
    stop: async () => {
      clearInterval(alive);
      Atomics.store(slots, SLOT.stopped, 1);
      Atomics.notify(slots, SLOT.stopped);
      await Promise.race([closed, new Promise((r) => setTimeout(r, 5_000).unref())]);
      await thread.terminate();
    },
  };
}
