import { checkLabHost, type Database } from '@tm/db';
import type { Logger } from 'pino';

/** Looks at the ML host once a minute around its scheduled runs (N810). */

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

  const pass = async () => {
    try {
      const seen = await checkLabHost(options.core, (options.now ?? (() => new Date()))());
      if (seen?.band && seen.band !== last) {
        const line = { silentMin: Math.round(seen.silentMin), band: seen.band };
        if (seen.band === 'none') options.logger.info(line, 'ML host is checking in');
        else options.logger.warn(line, 'ML host is not checking in');
      }
      last = seen?.band;
    } catch (err) {
      options.logger.error({ err }, 'ML host watch failed');
    }
  };

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = pass().finally(schedule);
    }, pollMs);
  };
  running = pass().finally(schedule);

  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}
