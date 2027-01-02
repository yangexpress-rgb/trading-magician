import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  executeWorkPackage,
  failureMessage,
  type BacktestExecutor,
  type ExecOutcome,
  type StudioProgress,
} from './backtest-exec';
import { loadBarStore } from './backtest-store';

/**
 * A Studio back test runs in its own Node process (N817). A simulation does not yield while it
 * runs (ADR 0081), and in the companion's process it would hold up the index outlook's clock,
 * which shares that process's one thread. In a child process it cannot, and it can be stopped
 * at once (killed) when an outlook window opens or a cancel arrives. The child reads its bars
 * from the market store module itself, and answers with one message.
 */

type ToChild = { packageText: string; storeModule: string };
type FromChild =
  { type: 'progress'; progress: StudioProgress } | { type: 'done'; outcome: ExecOutcome };

const CHILD_SCRIPT = fileURLToPath(import.meta.url);
const STOPPED = 'The back test was stopped';

/** Heap for the child: a big group run peaks near 1.4 GB on Railway (N711); the Studio has room. */
export const CHILD_HEAP_MB = 8_192;

/** The loader flags the child needs to run TypeScript: the parent's own when it has tsx. */
export function childExecArgv(parent: readonly string[] = process.execArgv): string[] {
  const kept = parent.filter((a) => !a.startsWith('--max-old-space-size'));
  const hasTsx = kept.some((a) => a.includes('tsx'));
  return [
    ...(hasTsx ? kept : [...kept, '--import', 'tsx']),
    `--max-old-space-size=${CHILD_HEAP_MB}`,
  ];
}

/** Runs each back test in a child process that loads `storeModule` for its bars. */
export function forkExecutor(options: {
  storeModule: string;
  script?: string;
  execArgv?: string[];
}): BacktestExecutor {
  return (packageText, hooks) =>
    new Promise<ExecOutcome>((resolve) => {
      if (hooks.signal.aborted) {
        resolve({ ok: false, message: STOPPED });
        return;
      }
      let settled = false;
      const done = (outcome: ExecOutcome) => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };
      const child = fork(options.script ?? CHILD_SCRIPT, ['--child'], {
        execArgv: options.execArgv ?? childExecArgv(),
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        serialization: 'advanced',
      });
      const stop = () => child.kill('SIGKILL');
      hooks.signal.addEventListener('abort', stop, { once: true });
      child.on('message', (raw) => {
        const m = raw as FromChild;
        if (m.type === 'progress') hooks.onProgress(m.progress);
        else if (m.type === 'done') done(m.outcome);
      });
      child.on('error', (error) =>
        done({ ok: false, message: hooks.signal.aborted ? STOPPED : failureMessage(error) }),
      );
      child.on('exit', (code, signal) => {
        hooks.signal.removeEventListener('abort', stop);
        done({
          ok: false,
          message: hooks.signal.aborted
            ? STOPPED
            : failureMessage(
                new Error(
                  `The back-test process ended without a result (${signal ?? `exit ${code ?? '?'}`})`,
                ),
              ),
        });
      });
      child.send({ packageText, storeModule: options.storeModule } satisfies ToChild, (error) => {
        if (error)
          done({ ok: false, message: hooks.signal.aborted ? STOPPED : failureMessage(error) });
      });
    });
}

/**
 * Strategy Tune 1c (ADR 0265): the child's memory, sampled each second, so a long run's peak
 * can be read against CHILD_HEAP_MB. `line()` is the one log line the child writes at its end:
 * peak V8 heap used (sampled), the process's peak resident size (the kernel's own figure), and
 * how long it ran.
 */
export function memorySampler(
  read: () => { heapUsed: number } = () => process.memoryUsage(),
  maxRssKb: () => number = () => process.resourceUsage().maxRSS,
  every = 1_000,
) {
  const started = Date.now();
  let peakHeap = read().heapUsed;
  const timer = setInterval(() => {
    peakHeap = Math.max(peakHeap, read().heapUsed);
  }, every);
  timer.unref();
  return {
    line(): string {
      clearInterval(timer);
      peakHeap = Math.max(peakHeap, read().heapUsed);
      // maxRSS is in kilobytes on macOS and Linux alike (libuv normalises it).
      return JSON.stringify({
        event: 'backtest_child_memory',
        peakHeapUsedMb: Math.round(peakHeap / 1_048_576),
        maxRssMb: Math.round(maxRssKb() / 1_024),
        heapLimitMb: CHILD_HEAP_MB,
        seconds: Math.round((Date.now() - started) / 1_000),
      });
    },
  };
}

/** The child's side: one package, one answer, then exit. */
async function childMain(): Promise<void> {
  const send = (m: FromChild) =>
    new Promise<void>((resolve) => {
      process.send?.(m, () => resolve());
    });
  const message = await new Promise<ToChild>((resolve) =>
    process.once('message', (m) => resolve(m as ToChild)),
  );
  const memory = memorySampler();
  let outcome: ExecOutcome;
  try {
    const store = await (await loadBarStore(message.storeModule))();
    try {
      outcome = await executeWorkPackage(message.packageText, store, {
        onProgress: (progress) => void send({ type: 'progress', progress }),
      });
    } finally {
      await store.close().catch(() => undefined);
    }
  } catch (error) {
    outcome = { ok: false, message: failureMessage(error) };
  }
  // One line in the companion's log (the child's stderr is the parent's).
  process.stderr.write(`${memory.line()}\n`);
  await send({ type: 'done', outcome });
  process.exit(0);
}

if (process.argv.includes('--child') && process.argv[1] === CHILD_SCRIPT && process.send) {
  void childMain();
}
