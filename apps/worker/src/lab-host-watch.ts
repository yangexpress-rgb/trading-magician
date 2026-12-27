import { checkLabHost, checkStoreUpdate, type Database } from '@tm/db';
import type { Logger } from 'pino';
import { setupRuns } from './setup-runs';

/**
 * Looks once a minute at the ML host around its scheduled runs (N810), and at whether the Mac
 * Studio's market store finished last night's update (N892).
 */

export interface LabHostWatchLoop {
  stop(): Promise<void>;
}

export function startLabHostWatchLoop(options: {
  core: Database;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  pollMs?: number;
  now?: () => Date;
}): LabHostWatchLoop {
  const pollMs = options.pollMs ?? 60_000;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let last: string | undefined;
  let late: boolean | undefined;
  const now = options.now ?? (() => new Date());

  const pass = async () => {
    try {
      const seen = await checkLabHost(options.core, now());
      if (seen?.band && seen.band !== last) {
        const line = { silentMin: Math.round(seen.silentMin), band: seen.band };
        if (seen.band === 'none') options.logger.info(line, 'ML host is checking in');
        else options.logger.warn(line, 'ML host is not checking in');
      }
      last = seen?.band;
    } catch (err) {
      options.logger.error({ err }, 'ML host watch failed');
    }
    try {
      const store = await checkStoreUpdate(options.core, now());
      if (store && store.late !== (late ?? false)) {
        const line = { finishedAt: store.finishedAt, dataThrough: store.dataThrough };
        if (store.late) options.logger.warn(line, 'Market store update not finished');
        else options.logger.info(line, 'Market store update finished');
      }
      late = store?.late;
    } catch (err) {
      options.logger.error({ err }, 'Market store update watch failed');
    }
  };

  const timedPass = () => setupRuns.time('railway.host-watch', pass);
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = timedPass().finally(schedule);
    }, pollMs);
  };
  running = timedPass().finally(schedule);

  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}
