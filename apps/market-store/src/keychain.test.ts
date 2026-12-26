import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { runSecurity } from './keychain';

/** `security` that has answered and closed its input before this program closes it. */
vi.mock('node:child_process', () => ({
  execFile: (
    _file: string,
    _args: string[],
    _options: unknown,
    done: (e: null, out: string) => void,
  ) => {
    const stdin = Object.assign(new EventEmitter(), {
      end: () => {
        stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        done(null, 'answer\n');
      },
    });
    return { stdin };
  },
}));

it('a Keychain command that ends before its input is closed still gives its answer (N881)', async () => {
  await expect(runSecurity(['find-generic-password'])).resolves.toBe('answer\n');
});
