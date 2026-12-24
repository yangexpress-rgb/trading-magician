import { fork } from 'node:child_process';
import { access, readFile, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

/**
 * The Mac Studio's back tests on the 41fcca70 companion (fallback build, N817 runner only).
 *
 * This companion does NOT run the back-test engine itself: its own @tm/backtest is older than
 * the engine Railway runs (N800, N801, N802, N805 changed it, and it has no work package). Each
 * run is forked into a child process whose script is main's
 * `apps/companion/src/backtest-child.ts` in the market store's checkout (the owner names it with
 * `tm-companion backtest-child <path>`, or TM_STUDIO_BACKTEST_CHILD). That file imports its own
 * checkout's @tm/backtest (`runWorkPackage`) and loads the store module itself, so the engine,
 * the package decoding and the result encoding are all main's. Without a child script this
 * companion claims no back test; there is no fallback to an engine of its own.
 *
 * The messages, exactly as main's backtest-child.ts (9d62b6e4) reads and writes them, over
 * Node's IPC channel with `serialization: 'advanced'`:
 *
 *   parent → child, once:  { packageText: string, storeModule: string }
 *   child → parent, 0..n:  { type: 'progress', progress: { stage, done, total } }
 *   child → parent, once:  { type: 'done', outcome: { ok: true, result: string,
 *                              store: { version: string, dataThrough: string | null } }
 *                            | { ok: false, message: string } }
 *
 * The child is started as `node <execArgv> <script> --child`; main's file runs its side only
 * when `process.argv[1]` equals its own path, so the script is given as its real path.
 */

export type StudioProgress = {
  stage: 'loading' | 'simulating' | 'saving';
  done: number;
  total: number;
};

export type ExecOutcome =
  | {
      ok: true;
      /** The result as main's `encodeValue` writes it, as JSON text; passed on untouched. */
      result: string;
      /** The store version the child read just before the bars. */
      store: { version: string; dataThrough: string | null };
    }
  | { ok: false; message: string };

/** Runs one back test; `signal` stops it (the child process is killed). */
export type BacktestExecutor = (
  packageText: string,
  hooks: { onProgress: (p: StudioProgress) => void; signal: AbortSignal },
) => Promise<ExecOutcome>;

/** What the parent sends (main's `ToChild`). */
export type ToChild = { packageText: string; storeModule: string };
/** What the child answers (main's `FromChild`). */
export type FromChild =
  { type: 'progress'; progress: StudioProgress } | { type: 'done'; outcome: ExecOutcome };

/** The environment name that overrides the configured child script. */
export const CHILD_SCRIPT_ENV = 'TM_STUDIO_BACKTEST_CHILD';

const STOPPED = 'The back test was stopped';
// main's worker words (ENGINE_FAILURE_TEXT + the worker's suffix), for failures on this side.
const GENERIC_FAILURE = 'The back test could not be completed. Try again, or change the dates.';

/** Heap for the child, as main gives it: a big group run peaks near 1.4 GB on Railway (N711). */
export const CHILD_HEAP_MB = 8_192;

/** The configured child script's path, or undefined when none is set. */
export function backtestChildScript(
  configured: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const path = env[CHILD_SCRIPT_ENV]?.trim() || configured?.trim();
  return path || undefined;
}

export class BacktestChildError extends Error {
  override name = 'BacktestChildError';
}

/**
 * Checks that `path` is a readable, absolute file that speaks main's protocol (it carries
 * main's markers), and returns its real path (main's file compares argv[1] with its own).
 */
export async function resolveChildScript(path: string): Promise<string> {
  if (!isAbsolute(path))
    throw new BacktestChildError(`The back-test child script must be an absolute path: ${path}`);
  try {
    await access(path, constants.R_OK);
  } catch {
    throw new BacktestChildError(`The back-test child script cannot be read: ${path}`);
  }
  const real = await realpath(path);
  const text = await readFile(real, 'utf8');
  for (const marker of ["process.argv.includes('--child')", 'storeModule', "type: 'done'"])
    if (!text.includes(marker))
      throw new BacktestChildError(
        `${path} is not main's backtest-child.ts (it does not carry ${marker})`,
      );
  return real;
}

/** The loader flags the child needs to run TypeScript: the parent's own when it has tsx. */
export function childExecArgv(parent: readonly string[] = process.execArgv): string[] {
  const kept = parent.filter((a) => !a.startsWith('--max-old-space-size'));
  const hasTsx = kept.some((a) => a.includes('tsx'));
  return [
    ...(hasTsx ? kept : [...kept, '--import', 'tsx']),
    `--max-old-space-size=${CHILD_HEAP_MB}`,
  ];
}

function failure(error: unknown): string {
  const text =
    error instanceof Error
      ? error.message
          .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[address]')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 300)
      : '';
  return text ? `${GENERIC_FAILURE} Reason: ${text}` : GENERIC_FAILURE;
}

/** Runs each back test in main's child script, which loads `storeModule` for its bars. */
export function forkExecutor(options: {
  storeModule: string;
  /** main's backtest-child.ts, its real path (resolveChildScript). Required: no fallback. */
  script: string;
  execArgv?: string[];
  /** The child's working folder; the market store checkout's companion folder by default. */
  cwd?: string;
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
      const child = fork(options.script, ['--child'], {
        execArgv: options.execArgv ?? childExecArgv(),
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        serialization: 'advanced',
        // main's apps/companion: tsx and its tsconfig are looked up from main's checkout.
        cwd: options.cwd ?? dirname(dirname(options.script)),
      });
      const stop = () => child.kill('SIGKILL');
      hooks.signal.addEventListener('abort', stop, { once: true });
      child.on('message', (raw) => {
        const m = raw as FromChild;
        if (m?.type === 'progress') hooks.onProgress(m.progress);
        else if (m?.type === 'done') done(m.outcome);
      });
      child.on('error', (error) =>
        done({ ok: false, message: hooks.signal.aborted ? STOPPED : failure(error) }),
      );
      child.on('exit', (code, signal) => {
        hooks.signal.removeEventListener('abort', stop);
        done({
          ok: false,
          message: hooks.signal.aborted
            ? STOPPED
            : failure(
                new Error(
                  `The back-test process ended without a result (${signal ?? `exit ${code ?? '?'}`})`,
                ),
              ),
        });
      });
      child.send({ packageText, storeModule: options.storeModule } satisfies ToChild, (error) => {
        if (error) done({ ok: false, message: hooks.signal.aborted ? STOPPED : failure(error) });
      });
    });
}
