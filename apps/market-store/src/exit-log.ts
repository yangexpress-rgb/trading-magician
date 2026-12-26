import { constants } from 'node:os';

/**
 * Every command that writes to the store leaves its own ending in the store's
 * log (N835): the exit code and how long it ran, on success, on an error and
 * when it is stopped by a signal. A start without an end was killed outright
 * (SIGKILL, a power cut); launchd then holds the nightly job's last status.
 */

/** The update finished, but a part of it failed (the log names it). */
export const EXIT_PART_FAILED = 3;

export const LOGGED_COMMANDS: ReadonlySet<string> = new Set([
  'migrate',
  'backfill-daily',
  'backfill-minute',
  'backfill-options',
  'mirror-chains',
  'mirror-indices',
  'tickers',
  'update',
  'nightly',
]);

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

interface Proc {
  pid: number;
  on(event: string, listener: (code: number) => void): unknown;
  exit(code: number): unknown;
}

export interface ExitLog {
  /** A nightly tick that found nothing to do: only a failure is worth a line. */
  idle(): void;
}

export function logExit(
  command: string,
  log: (line: string) => void,
  proc: Proc = process as unknown as Proc,
  now: () => number = Date.now,
): ExitLog {
  const started = now();
  let idle = false;
  let signal: string | null = null;
  // The tick runs every 30 minutes and says itself when it starts the update.
  if (command !== 'nightly') log(`Command ${command} started (process ${proc.pid}).`);
  for (const s of SIGNALS) {
    proc.on(s, () => {
      signal = s;
      proc.exit(128 + constants.signals[s]);
    });
  }
  proc.on('exit', (code) => {
    if (idle && code === 0) return;
    const minutes = ((now() - started) / 60_000).toFixed(1);
    log(
      `Command ${command} ended: exit code ${code}${signal ? ` (${signal})` : ''}` +
        `${code === EXIT_PART_FAILED ? ', done but a part failed' : ''}, ${minutes} min.`,
    );
  });
  return {
    idle: () => {
      idle = true;
    },
  };
}
