import { mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  backtestChildScript,
  childExecArgv,
  CHILD_SCRIPT_ENV,
  forkExecutor,
  resolveChildScript,
  type StudioProgress,
} from './backtest-child';
import { loadBarStore } from './backtest-store';

/**
 * N817 on the 41fcca70 companion: each back test runs in main's child script (never an engine
 * of this companion's own), over main's message format.
 */

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const FAKE_STORE = fixture('fake-bar-store.ts');
const CHILD = fixture('protocol-child.ts');
const hooks = (signal = new AbortController().signal) => {
  const seen: StudioProgress[] = [];
  return { seen, onProgress: (p: StudioProgress) => void seen.push(p), signal };
};

describe('the back-test child script (N817, fallback build)', () => {
  it('loads the store module and reads its version as text', async () => {
    const store = await (await loadBarStore(FAKE_STORE))();
    expect(await store.version()).toEqual({ version: '3', dataThrough: '2026-12-21' });
    await expect(loadBarStore('relative/path.ts')).rejects.toThrow(/absolute path/);
    await expect(
      loadBarStore(fileURLToPath(new URL('./backtest-windows.ts', import.meta.url))),
    ).rejects.toThrow(/does not export openBarStore/);
  });

  it('is named by the environment first, then the settings', () => {
    expect(backtestChildScript(undefined, {})).toBeUndefined();
    expect(backtestChildScript(' /a/child.ts ', {})).toBe('/a/child.ts');
    expect(backtestChildScript('/a/child.ts', { [CHILD_SCRIPT_ENV]: '/b/child.ts' })).toBe(
      '/b/child.ts',
    );
  });

  it('refuses a relative, missing or foreign script, and resolves links', async () => {
    await expect(resolveChildScript('child.ts')).rejects.toThrow(/absolute path/);
    await expect(resolveChildScript('/nowhere/backtest-child.ts')).rejects.toThrow(
      /cannot be read/,
    );
    await expect(resolveChildScript(FAKE_STORE)).rejects.toThrow(/not main's backtest-child/);
    const dir = await mkdtemp(join(tmpdir(), 'tm-child-'));
    const link = join(dir, 'link.ts');
    await symlink(CHILD, link);
    expect(await resolveChildScript(link)).toBe(CHILD);
    await writeFile(join(dir, 'empty.ts'), '');
    await expect(resolveChildScript(join(dir, 'empty.ts'))).rejects.toThrow(/not main's/);
  });

  it('keeps the parent loader flags and adds the heap size', () => {
    expect(childExecArgv(['--import', 'file:///x/tsx/loader.mjs'])).toEqual([
      '--import',
      'file:///x/tsx/loader.mjs',
      '--max-old-space-size=8192',
    ]);
    expect(childExecArgv([])).toEqual(['--import', 'tsx', '--max-old-space-size=8192']);
  });

  it('sends the package and store module, passes progress and the result on untouched', async () => {
    const run = forkExecutor({ storeModule: FAKE_STORE, script: CHILD });
    const h = hooks();
    const out = await run('{"version":1,"x":[1,2]}', h);
    expect(out).toEqual({
      ok: true,
      result: '{"echo":{"version":1,"x":[1,2]}}',
      store: { version: '3', dataThrough: '2026-12-21' },
    });
    expect(h.seen).toEqual([{ stage: 'simulating', done: 1, total: 2 }]);
    expect(await run('not json', hooks())).toEqual({
      ok: false,
      message: 'The work package cannot be read',
    });
  }, 60_000);

  it('a child that ends without an answer fails in the worker words', async () => {
    const out = await forkExecutor({ storeModule: FAKE_STORE, script: CHILD })('crash', hooks());
    expect(out).toEqual({
      ok: false,
      message:
        'The back test could not be completed. Try again, or change the dates. Reason: The back-test process ended without a result (exit 3)',
    });
  }, 60_000);

  it('a stopped child answers that it was stopped', async () => {
    const run = forkExecutor({ storeModule: FAKE_STORE, script: CHILD });
    const abort = new AbortController();
    abort.abort();
    expect(await run('{}', hooks(abort.signal))).toEqual({
      ok: false,
      message: 'The back test was stopped',
    });
    const later = new AbortController();
    const h = hooks(later.signal);
    const out = run('hang', h);
    await new Promise((r) => setTimeout(r, 1_500));
    later.abort();
    expect(await out).toEqual({ ok: false, message: 'The back test was stopped' });
  }, 60_000);
});
