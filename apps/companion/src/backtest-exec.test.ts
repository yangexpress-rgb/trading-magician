import { BarLoadError, ENGINE_FAILURE_TEXT } from '@tm/backtest';
import { UnsupportedBarRequestError } from '@tm/domain';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { childExecArgv, forkExecutor } from './backtest-child';
import { executeWorkPackage, failureMessage } from './backtest-exec';
import { loadBarStore } from './backtest-store';

/** N817: a Studio back test fails in the worker's words, and runs in its own process. */

const FAKE_STORE = fileURLToPath(new URL('./fixtures/fake-bar-store.ts', import.meta.url));

describe('running a work package on the Studio (N817)', () => {
  it('words a failure as the worker does', () => {
    expect(failureMessage(new UnsupportedBarRequestError('No bars for DEMO-A'))).toBe(
      'No bars for DEMO-A',
    );
    expect(failureMessage(new BarLoadError('DEMO-A', new Error('down')))).toMatch(/DEMO-A/);
    expect(
      failureMessage(new Error('connect to postgres://user:secret@127.0.0.1:54332/x failed')),
    ).toBe(
      `${ENGINE_FAILURE_TEXT} Try again, or change the dates. Reason: connect to [address] failed`,
    );
  });

  it('refuses a package it cannot read, without throwing', async () => {
    const store = await (await loadBarStore(FAKE_STORE))();
    const out = await executeWorkPackage('{"version":99}', store, { onProgress: () => undefined });
    expect(out).toMatchObject({ ok: false, message: expect.stringContaining('version 99') });
  });

  it('loads the store module and reads its version as text', async () => {
    const store = await (await loadBarStore(FAKE_STORE))();
    expect(await store.version()).toEqual({ version: '3', dataThrough: '2026-12-21' });
    await expect(loadBarStore('relative/path.ts')).rejects.toThrow(/absolute path/);
    await expect(
      loadBarStore(fileURLToPath(new URL('./backtest-windows.ts', import.meta.url))),
    ).rejects.toThrow(/does not export openBarStore/);
  });

  it('keeps the parent loader flags and adds the heap size', () => {
    expect(childExecArgv(['--import', 'file:///x/tsx/loader.mjs'])).toEqual([
      '--import',
      'file:///x/tsx/loader.mjs',
      '--max-old-space-size=8192',
    ]);
    expect(childExecArgv([])).toEqual(['--import', 'tsx', '--max-old-space-size=8192']);
  });

  it('runs in a child process and answers once', async () => {
    const run = forkExecutor({ storeModule: FAKE_STORE });
    const out = await run('not json', {
      onProgress: () => undefined,
      signal: new AbortController().signal,
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.message).toContain(ENGINE_FAILURE_TEXT);
  }, 60_000);

  it('a stopped child answers that it was stopped', async () => {
    const run = forkExecutor({ storeModule: FAKE_STORE });
    const abort = new AbortController();
    abort.abort();
    expect(await run('{}', { onProgress: () => undefined, signal: abort.signal })).toEqual({
      ok: false,
      message: 'The back test was stopped',
    });
    // Killed while it works.
    const later = new AbortController();
    const out = run('{}', { onProgress: () => undefined, signal: later.signal });
    later.abort();
    expect(await out).toEqual({ ok: false, message: 'The back test was stopped' });
  }, 60_000);
});
