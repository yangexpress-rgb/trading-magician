import {
  BarLoadError,
  DEFAULT_BACKTEST_INPUTS,
  encodeWorkPackage,
  ENGINE_FAILURE_TEXT,
  WORK_PACKAGE_VERSION,
} from '@tm/backtest';
import {
  createDefinition,
  newWheelDefinition,
  regularSession,
  sequentialIds,
  tradingDays,
  UnsupportedBarRequestError,
  type BarRequest,
} from '@tm/domain';
import Decimal from 'decimal.js';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { childExecArgv, forkExecutor } from './backtest-child';
import {
  executeWorkPackage,
  failureMessage,
  earlierShareText,
  leaveOut,
  LEFT_OUT_DURING_UPDATE,
  OPTIONS_NOT_ON_STUDIO,
  UPDATE_POLL_MS,
  type StudioProgress,
} from './backtest-exec';
import { loadBarStore } from './backtest-store';

/** N817: a Studio back test fails in the worker's words, and runs in its own process. */

/** One flat daily bar a session. */
const createDemoBars = () => ({
  getBars: async (req: BarRequest) => {
    const p = new Decimal(500);
    return {
      bars: tradingDays(req.from, req.to).map((d) => {
        const { open: start, close: end } = regularSession(d)!;
        return { start, end, open: p, high: p, low: p, close: p, volume: p };
      }),
      dataVersion: 'test@1',
      warnings: [],
    };
  },
});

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

  it("keeps the store module's 1-minute reader (N916)", async () => {
    const store = await (await loadBarStore(FAKE_STORE))();
    expect(store.minutes).toBeTypeOf('function');
    expect(await store.minutes!('SPY', '2024-01-02', '2024-01-03')).toEqual([
      { t: '2024-01-02T14:30:00Z', o: 7, h: 7, l: 7, c: 7, v: 1 },
    ]);
  });

  it('has the store fetch what it lacks before the version and the bars are read (N834)', async () => {
    const spec = {
      instrumentId: 'i1',
      interval: '1d',
      adjustment: 'split_only',
      session: 'regular',
    } as const;
    const inputs = { ...DEFAULT_BACKTEST_INPUTS, from: '2024-02-01', to: '2024-04-19' };
    const text = encodeWorkPackage({
      version: WORK_PACKAGE_VERSION,
      runId: '00000000-0000-4000-8000-0000000000c1',
      inputs,
      definition: createDefinition(sequentialIds('g')),
      instruments: new Map([['i1', { symbol: 'TQQQ', assetClass: 'stock', lotSize: '1' }]]),
      members: [],
      plans: [{ spec, from: '2024-01-02', to: '2024-04-19' }],
      universeWarnings: [],
      readWarnings: [],
    });
    const order: string[] = [];
    let asked: readonly BarRequest[] = [];
    const store = (lacks: string | null) => ({
      ensure: async (requests: readonly BarRequest[]) => {
        order.push('ensure');
        asked = requests;
        return lacks;
      },
      version: async () => {
        order.push('version');
        return { version: '4', dataThrough: '2026-12-23' };
      },
      bars: {
        getBars: async () => {
          order.push('bars');
          throw new UnsupportedBarRequestError('no bars');
        },
      },
    });
    const run = (lacks: string | null) =>
      executeWorkPackage(text, store(lacks), { onProgress: () => undefined });
    await run(null);
    expect(order).toEqual(['ensure', 'version', 'bars']);
    expect(asked).toEqual([
      { ...spec, symbol: 'TQQQ', assetClass: 'stock', from: '2024-01-02', to: '2024-04-19' },
    ]);
    // What could not be fetched stops the run before it reads anything.
    order.length = 0;
    expect(await run('The store lacks TQQQ')).toEqual({
      ok: false,
      message: 'The store lacks TQQQ',
    });
    expect(order).toEqual(['ensure']);
  });

  it('waits for the store update for a symbol it cannot go without, and may be canceled (N949)', async () => {
    vi.useFakeTimers();
    try {
      const inputs = { ...DEFAULT_BACKTEST_INPUTS, from: '2024-01-02', to: '2024-04-19' };
      const spec = {
        instrumentId: 'i1',
        interval: '1d',
        adjustment: 'split_only',
        session: 'regular',
      } as const;
      const pack = (members: string[]) =>
        encodeWorkPackage({
          version: WORK_PACKAGE_VERSION,
          runId: '00000000-0000-4000-8000-0000000000c3',
          inputs,
          definition: createDefinition(sequentialIds('g')),
          instruments: new Map([['i1', { symbol: 'NEW', assetClass: 'stock', lotSize: '1' }]]),
          members,
          plans: [{ spec, from: '2024-01-02', to: '2024-04-19' }],
          universeWarnings: [],
          readWarnings: [],
        });
      let updating = 2;
      const read: string[] = [];
      const store = {
        ensure: async () => null,
        version: async () => ({
          version: '4',
          dataThrough: '2026-12-29',
          ...(updating-- > 0 ? { leftOut: ['NEW'] } : {}),
        }),
        bars: {
          getBars: async (r: BarRequest) => {
            read.push(r.symbol);
            throw new UnsupportedBarRequestError('no bars');
          },
        },
      };
      const stages: StudioProgress[] = [];
      const going = executeWorkPackage(pack([]), store, { onProgress: (p) => stages.push(p) });
      await vi.advanceTimersByTimeAsync(UPDATE_POLL_MS * 2);
      await going;
      expect(stages.filter((p) => p.stage === 'waiting_update')).toEqual([
        { stage: 'waiting_update', done: 0, total: 0, symbols: ['NEW'] },
        { stage: 'waiting_update', done: 0, total: 0, symbols: ['NEW'] },
      ]);
      expect(stages.at(-1)?.stage).not.toBe('waiting_update');
      // Read only once the update ended.
      expect(read).toEqual(['NEW']);

      // Its owner cancels it while it waits.
      updating = 5;
      const abort = new AbortController();
      const waiting = executeWorkPackage(pack([]), store, {
        onProgress: () => undefined,
        signal: abort.signal,
      });
      await vi.advanceTimersByTimeAsync(1);
      abort.abort();
      expect(await waiting).toEqual({ ok: false, message: 'The back test was stopped' });

      // A group's member does not hold the run up: it is left out.
      updating = 5;
      read.length = 0;
      const member: StudioProgress[] = [];
      await executeWorkPackage(pack(['i1']), store, { onProgress: (p) => member.push(p) });
      expect(member.some((p) => p.stage === 'waiting_update')).toBe(false);
      expect(read).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the underlyings an options run trades, and reads their contracts in the store (N846)', async () => {
    const inputs = { ...DEFAULT_BACKTEST_INPUTS, from: '2024-03-01', to: '2024-04-19' };
    const spec = {
      instrumentId: 'i1',
      interval: '1d',
      adjustment: 'split_only',
      session: 'regular',
    } as const;
    const text = encodeWorkPackage({
      version: WORK_PACKAGE_VERSION,
      runId: '00000000-0000-4000-8000-0000000000c2',
      inputs,
      definition: newWheelDefinition({ underlyingId: 'i1', accountId: 'a1' }),
      instruments: new Map([['i1', { symbol: 'SPY', assetClass: 'etf', lotSize: '1' }]]),
      members: [],
      plans: [{ spec, from: '2024-03-01', to: '2024-04-19' }],
      universeWarnings: [],
      readWarnings: [],
      optionsSettings: { enabled: true, fillSlippagePct: '5' },
    });
    let asked: unknown;
    const listed: string[] = [];
    const store = {
      ensure: async (_: readonly BarRequest[], needs: unknown) => {
        asked = needs;
        return null;
      },
      version: async () => ({ version: '4', dataThrough: '2024-04-19' }),
      bars: createDemoBars(),
    };
    const run = (s: Parameters<typeof executeWorkPackage>[1]) =>
      executeWorkPackage(text, s, { onProgress: () => undefined });
    // A store from before N846 has no options history: refused, and nothing is fetched.
    expect(await run(store)).toEqual({ ok: false, message: OPTIONS_NOT_ON_STUDIO });
    expect(asked).toBeUndefined();
    await run({
      ...store,
      optionsHistory: () => ({
        contracts: async (q) => {
          listed.push(q.underlying);
          return [];
        },
        bars: async () => new Map(),
      }),
    });
    expect(asked).toEqual([{ underlying: 'SPY', to: '2024-04-19' }]);
    expect(listed).toEqual(['SPY']);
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

describe('leaveOut (N949)', () => {
  it('refuses, in words for people, the symbols the store did not hold yet', async () => {
    const asked: string[] = [];
    const bars = {
      getBars: async (r: { symbol: string }) => {
        asked.push(r.symbol);
        return { bars: [], dataVersion: 'v', warnings: [] } as never;
      },
    } as never;
    const wrapped = leaveOut(bars, ['NEW']);
    await wrapped.getBars({ symbol: 'KO' } as never);
    await expect(wrapped.getBars({ symbol: 'NEW' } as never)).rejects.toThrow(
      LEFT_OUT_DURING_UPDATE,
    );
    expect(asked).toEqual(['KO']);
    expect(leaveOut(bars, undefined)).toBe(bars);
  });
});

describe('an earlier company under a ticker (N949)', () => {
  it('is refused in words for people, naming the present share’s first day', async () => {
    const bars = { getBars: async () => ({}) as never } as never;
    await expect(
      leaveOut(bars, undefined, ['NEWCO 2024-06-12']).getBars({ symbol: 'NEWCO' } as never),
    ).rejects.toThrow(earlierShareText('2024-06-12'));
  });
});
