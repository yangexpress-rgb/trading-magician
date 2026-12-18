import { parentPort, workerData } from 'node:worker_threads';
import { createDb, heartbeatRun, withTenant } from '@tm/db';
import { SLOT, STAGES, type HeartbeatSettings } from './backtest-heartbeat';

/**
 * N773 (spec Dec 18 Q4): the back test heartbeat, on its own thread with its own
 * connection, so it keeps beating while the simulation holds the main thread.
 * It beats while the run moves: the main thread bumps a counter as it works (each
 * simulated bar, and a timer while it awaits). A counter that stops moving for
 * `stallMs` stops the beats for good, so a stuck run's lease lapses like a dead worker's.
 */
const settings = workerData as HeartbeatSettings;
const shared = new Int32Array(settings.shared);
const handle = createDb(settings.databaseUrl, { max: 1 });
let lastTick = -1;
let movedAt = Date.now();
let stopped = false;
let stalled = false;

async function beat(): Promise<void> {
  const tick = Atomics.load(shared, SLOT.tick);
  if (tick !== lastTick) {
    lastTick = tick;
    movedAt = Date.now();
  }
  // Once stuck, the run stays given up: its lease lapses and the queue retries or fails it.
  if (stalled) return;
  if (Date.now() - movedAt > settings.stallMs) {
    stalled = true;
    parentPort?.postMessage({ type: 'stalled' });
    return;
  }
  const lease = await withTenant(handle.db, { userId: settings.userId }, (tx) =>
    heartbeatRun(tx, settings.runId, settings.workerId, settings.leaseSeconds, {
      stage: STAGES[Atomics.load(shared, SLOT.stage)] ?? 'loading',
      done: Atomics.load(shared, SLOT.done),
      total: Atomics.load(shared, SLOT.total),
    }),
  );
  parentPort?.postMessage(
    lease === null ? { type: 'lost' } : { type: 'beat', cancelRequested: lease.cancelRequested },
  );
}

async function loop(): Promise<void> {
  while (!stopped && Atomics.load(shared, SLOT.stopped) === 0) {
    try {
      await beat();
    } catch (error) {
      parentPort?.postMessage({ type: 'error', message: (error as Error).message });
    }
    // Sleeps until the next beat, or wakes at once when the main thread stops it.
    Atomics.wait(shared, SLOT.stopped, 0, settings.everyMs);
  }
  await handle.close();
  parentPort?.postMessage({ type: 'closed' });
}

parentPort?.on('message', (m: { type?: string }) => {
  if (m.type === 'stop') stopped = true;
});
void loop();
