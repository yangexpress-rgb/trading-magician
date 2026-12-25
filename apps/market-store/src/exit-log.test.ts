import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { EXIT_PART_FAILED, logExit } from './exit-log';

function setup(command: string) {
  const lines: string[] = [];
  let t = 0;
  const events = new EventEmitter();
  const proc = Object.assign(events, {
    pid: 42,
    exit: (code: number) => events.emit('exit', code),
  });
  const exitLog = logExit(
    command,
    (l) => lines.push(l),
    proc,
    () => t,
  );
  return { lines, proc, exitLog, at: (ms: number) => (t = ms) };
}

describe('the exit code in the store’s log (N835)', () => {
  it('records the start, the code and the minutes', () => {
    const s = setup('update');
    s.at(68.4 * 60_000);
    s.proc.exit(0);
    expect(s.lines).toEqual([
      'Command update started (process 42).',
      'Command update ended: exit code 0, 68.4 min.',
    ]);
  });

  it('tells a failure, a part that failed and a signal apart', () => {
    const failed = setup('update');
    failed.proc.exit(1);
    expect(failed.lines.at(-1)).toBe('Command update ended: exit code 1, 0.0 min.');
    const part = setup('update');
    part.proc.exit(EXIT_PART_FAILED);
    expect(part.lines.at(-1)).toBe(
      'Command update ended: exit code 3, done but a part failed, 0.0 min.',
    );
    const stopped = setup('backfill-daily');
    stopped.proc.emit('SIGTERM');
    expect(stopped.lines.at(-1)).toBe(
      'Command backfill-daily ended: exit code 143 (SIGTERM), 0.0 min.',
    );
  });

  it('says nothing for a nightly tick with nothing to do, unless it failed', () => {
    const quiet = setup('nightly');
    quiet.exitLog.idle();
    quiet.proc.exit(0);
    expect(quiet.lines).toEqual([]);
    const broken = setup('nightly');
    broken.proc.exit(1);
    expect(broken.lines).toEqual(['Command nightly ended: exit code 1, 0.0 min.']);
  });
});
