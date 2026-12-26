import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { logDir } from './config';

/**
 * Plain lines to stdout and to the store's own log file
 * (`<store home>/logs/market-store.log`). Nothing secret is ever passed here:
 * the key, the pairing token and the database password never reach a log line.
 */
export function makeLog(home: string, echo = true): (line: string) => void {
  const dir = logDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'market-store.log');
  return (line: string) => {
    const stamped = `${new Date().toISOString()} ${line}`;
    if (echo) process.stdout.write(`${line}\n`);
    try {
      appendFileSync(file, `${stamped}\n`, { mode: 0o600 });
    } catch {
      // A full disk must not stop the run; stdout still has it.
    }
  };
}
